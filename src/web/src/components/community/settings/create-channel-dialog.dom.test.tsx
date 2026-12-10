import { describe, expect, it, vi } from "vitest"
import { render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { CreateChannelDialog } from "./create-channel-dialog"

async function chooseBotPermissionOption(
  user: ReturnType<typeof setupUser>,
  selectTrigger: HTMLElement,
  value: "write" | "read" | "none",
) {
  await user.click(selectTrigger)
  const option = await screen.findByTestId(tid.channelBotPermissionOption(value))
  await waitFor(() => {
    expect(option).toBeVisible()
    expect(getComputedStyle(option).pointerEvents).not.toBe("none")
    const positioner = option.closest<HTMLElement>("[data-slot='select-positioner']")
    if (positioner) {
      expect(getComputedStyle(positioner).pointerEvents).not.toBe("none")
    }
  })
  await user.click(option)
}

describe("CreateChannelDialog bot permissions", () => {
  it("keeps the Bot permissions row compact and shows the option explanation and tightening rule inside the help popover", async () => {
    const user = setupUser()
    const onCreate = vi.fn()
    const onClose = vi.fn()

    render(
      <CreateChannelDialog
        category="Public"
        initial={{
          name: "general",
          type: "text",
          postingPolicy: "everyone",
          botDefaultPermission: "write",
        }}
        canEditPostingPolicy
        canEditBotDefaultPermission
        onClose={onClose}
        onCreate={onCreate}
      />,
    )

    const selectTrigger = screen.getByTestId(tid.channelBotPermissionSelect)
    const helpTrigger = screen.getByTestId(tid.channelBotPermissionHelp)
    expect(selectTrigger).toHaveTextContent("Can read & write")
    // Inline description and tightening copy must stay out of the dialog body.
    expect(screen.queryByText("Server bots can read and post here")).toBeNull()
    expect(screen.queryByTestId(tid.channelBotPermissionTightenNote)).toBeNull()
    expect(screen.queryByTestId(tid.channelBotPermissionHelpContent)).toBeNull()

    // Clicking the help trigger opens the popover with the selected option explanation.
    await user.click(helpTrigger)
    const initialPopover = await screen.findByTestId(tid.channelBotPermissionHelpContent)
    expect(initialPopover).toHaveTextContent("Can read & write")
    expect(initialPopover).toHaveTextContent("Server bots can read and post here")
    expect(screen.queryByTestId(tid.channelBotPermissionTightenNote)).toBeNull()
    await user.click(helpTrigger)

    // Switching off write keeps the dialog body clean and surfaces the tightening rule inside the popover.
    await chooseBotPermissionOption(user, selectTrigger, "none")

    expect(selectTrigger).toHaveTextContent("No access")
    expect(screen.queryByText("Hidden from bots unless granted access")).toBeNull()
    expect(screen.queryByTestId(tid.channelBotPermissionTightenNote)).toBeNull()

    await user.click(helpTrigger)
    const tightenedPopover = await screen.findByTestId(tid.channelBotPermissionHelpContent)
    expect(tightenedPopover).toHaveTextContent("No access")
    expect(tightenedPopover).toHaveTextContent("Hidden from bots unless granted access")
    expect(screen.getByTestId(tid.channelBotPermissionTightenNote)).toHaveTextContent(
      "Admin bots stay set to Can read & write. Other bots inherit the new default.",
    )

    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(onCreate).toHaveBeenCalledWith({
      name: "general",
      type: "text",
      postingPolicy: "everyone",
      botDefaultPermission: "none",
    })
  })

  it("opens the Bot permissions help popover on hover and omits the edit tightening rule in create mode", async () => {
    const user = setupUser()

    render(
      <CreateChannelDialog
        category="Public"
        canEditPostingPolicy
        canEditBotDefaultPermission
        onClose={vi.fn()}
        onCreate={vi.fn()}
      />,
    )

    const selectTrigger = screen.getByTestId(tid.channelBotPermissionSelect)
    await chooseBotPermissionOption(user, selectTrigger, "read")

    const helpTrigger = screen.getByTestId(tid.channelBotPermissionHelp)
    await user.hover(helpTrigger)
    const popover = await screen.findByTestId(tid.channelBotPermissionHelpContent)
    expect(popover).toHaveTextContent("Read-only")
    expect(popover).toHaveTextContent("Bots can read and wake on @mention")
    expect(screen.queryByTestId(tid.channelBotPermissionTightenNote)).toBeNull()
  })
})
