import { describe, expect, it, vi } from "vitest"
import { render, screen, setupUser } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { CreateChannelDialog } from "./create-channel-dialog"

describe("CreateChannelDialog bot permissions", () => {
  it("renders compact Bot permissions select, tightening helper note when switching from write, and submits botDefaultPermission", async () => {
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
    expect(selectTrigger).toHaveTextContent("Can read & write")
    expect(screen.queryByTestId(tid.channelBotPermissionTightenNote)).toBeNull()

    await user.click(selectTrigger)
    const noneOption = await screen.findByTestId(tid.channelBotPermissionOption("none"))
    await user.click(noneOption)

    expect(selectTrigger).toHaveTextContent("No access")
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
})
