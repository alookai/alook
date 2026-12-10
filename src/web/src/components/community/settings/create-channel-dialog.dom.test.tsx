import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { CreateChannelDialog } from "./create-channel-dialog"

describe("CreateChannelDialog bot access policy", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("renders 3 bot access options on create and submits the chosen policy", async () => {
    const onCreate = vi.fn()
    const onClose = vi.fn()
    const view = render(
      <CreateChannelDialog
        category="General"
        canEditBotAccessPolicy
        onClose={onClose}
        onCreate={onCreate}
      />,
    )
    try {
      const nameInput = document.body.querySelector('input[aria-label="Channel name"]') as HTMLInputElement
      expect(nameInput).not.toBeNull()
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
        setter?.call(nameInput, "ops-alerts")
        nameInput.dispatchEvent(new Event("input", { bubbles: true }))
      })

      expect(document.body.querySelector(`[data-testid="${tid.channelBotAccessGroup}"]`)).not.toBeNull()
      const adminsOption = document.body.querySelector(`[data-testid="${tid.channelBotAccessOption("admins_only")}"]`) as HTMLElement
      expect(adminsOption).not.toBeNull()
      await act(async () => {
        adminsOption.click()
      })
      // Create mode does not show the edit-only tightening note.
      expect(document.body.querySelector(`[data-testid="${tid.channelBotAccessTightenNote}"]`)).toBeNull()

      const submitBtn = document.body.querySelector(`[data-testid="${tid.createChannelSubmit}"]`) as HTMLButtonElement
      await act(async () => {
        submitBtn.click()
      })
      expect(onCreate).toHaveBeenCalledWith({
        name: "ops-alerts",
        type: "text",
        botAccessPolicy: "admins_only",
      })
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      view.unmount()
    }
  })

  it("shows tightening note when switching from all to restricted in edit mode while keeping Read-only orthogonal", async () => {
    const onCreate = vi.fn()
    const view = render(
      <CreateChannelDialog
        category="General"
        initial={{ name: "general", type: "text", postingPolicy: "everyone", botAccessPolicy: "all" }}
        canEditPostingPolicy
        canEditBotAccessPolicy
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    )
    try {
      expect(document.body.querySelector(`[data-testid="${tid.channelReadOnlySwitch}"]`)).not.toBeNull()
      expect(document.body.querySelector(`[data-testid="${tid.channelBotAccessTightenNote}"]`)).toBeNull()

      const membersOption = document.body.querySelector(`[data-testid="${tid.channelBotAccessOption("members_can_add")}"]`) as HTMLElement
      await act(async () => {
        membersOption.click()
      })

      const note = document.body.querySelector(`[data-testid="${tid.channelBotAccessTightenNote}"]`)
      expect(note?.textContent).toContain("Admin bots stay added")

      const submitBtn = document.body.querySelector(`[data-testid="${tid.createChannelSubmit}"]`) as HTMLButtonElement
      expect(submitBtn.disabled).toBe(false)
      await act(async () => {
        submitBtn.click()
      })
      expect(onCreate).toHaveBeenCalledWith({
        name: "general",
        type: "text",
        postingPolicy: "everyone",
        botAccessPolicy: "members_can_add",
      })
    } finally {
      view.unmount()
    }
  })

  it("hides bot access selector when canEditBotAccessPolicy is false (private channels or non-admins)", () => {
    const view = render(
      <CreateChannelDialog
        category="Private"
        initial={{ name: "secret", type: "text", postingPolicy: "everyone" }}
        canEditPostingPolicy
        canEditBotAccessPolicy={false}
        onClose={vi.fn()}
        onCreate={vi.fn()}
      />,
    )
    try {
      expect(document.body.querySelector(`[data-testid="${tid.channelBotAccessGroup}"]`)).toBeNull()
    } finally {
      view.unmount()
    }
  })
})
