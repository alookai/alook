import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { describe, expect, it, vi } from "vitest"
import { render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { CHANNEL_DEFAULT_NOTIFICATION_INHERIT } from "@/lib/community/channels/default-notification-options"
import { CreateChannelDialog } from "./create-channel-dialog"

async function chooseSelectOption(
  user: ReturnType<typeof setupUser>,
  selectTrigger: HTMLElement,
  optionTestId: string,
) {
  await user.click(selectTrigger)
  const option = await screen.findByTestId(optionTestId)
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

function chooseBotPermissionOption(
  user: ReturnType<typeof setupUser>,
  selectTrigger: HTMLElement,
  value: "write" | "read" | "none",
) {
  return chooseSelectOption(user, selectTrigger, tid.channelBotPermissionOption(value))
}

describe("CreateChannelDialog bot permissions", () => {
  it("renders full-width inline descriptions and shows the tightening help popover only when switching off write in edit mode", async () => {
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
    expect(screen.getByText("Only admins and allowed posters can post")).toBeVisible()
    expect(screen.getByText("Server bots can read and post here")).toBeVisible()
    // Help trigger stays hidden while editing a channel that remains on write.
    expect(screen.queryByTestId(tid.channelBotPermissionHelp)).toBeNull()
    expect(screen.queryByTestId(tid.channelBotPermissionTightenNote)).toBeNull()

    // Switching off write updates the inline description and reveals the conditional tightening help trigger.
    await chooseBotPermissionOption(user, selectTrigger, "none")

    expect(selectTrigger).toHaveTextContent("No access")
    expect(screen.getByText("Hidden from bots unless granted access")).toBeVisible()
    expect(screen.queryByTestId(tid.channelBotPermissionTightenNote)).toBeNull()

    const helpTrigger = screen.getByTestId(tid.channelBotPermissionHelp)
    await user.click(helpTrigger)
    const tightenedPopover = await screen.findByTestId(tid.channelBotPermissionHelpContent)
    expect(tightenedPopover).toHaveTextContent(
      "Bots owned by admins keep read & write access. "
        + "Other bots without custom channel permissions follow this new default.",
    )
    expect(tightenedPopover).not.toHaveTextContent("No access")
    expect(tightenedPopover).not.toHaveTextContent("Hidden from bots unless granted access")
    expect(screen.getByTestId(tid.channelBotPermissionTightenNote)).toBeVisible()

    // Switching back to write hides the tightening help trigger again.
    await chooseBotPermissionOption(user, selectTrigger, "write")
    expect(screen.getByText("Server bots can read and post here")).toBeVisible()
    expect(screen.queryByTestId(tid.channelBotPermissionHelp)).toBeNull()

    // Hovering the tightening trigger in edit mode also opens the popover.
    await chooseBotPermissionOption(user, selectTrigger, "read")
    expect(screen.getByText("Server bots can read and react here")).toBeVisible()
    await user.hover(screen.getByTestId(tid.channelBotPermissionHelp))
    const hoveredPopover = await screen.findByTestId(tid.channelBotPermissionHelpContent)
    expect(hoveredPopover).toHaveTextContent(
      "Bots owned by admins keep read & write access. "
        + "Other bots without custom channel permissions follow this new default.",
    )
    expect(hoveredPopover).not.toHaveTextContent("Read-only")

    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(onCreate).toHaveBeenCalledWith({
      name: "general",
      type: "text",
      postingPolicy: "everyone",
      botDefaultPermission: "read",
    })
  })

  it("collapses permissions under Advanced in create mode, preserves edits across collapse, and omits the tightening help trigger", async () => {
    const user = setupUser()
    const onCreate = vi.fn()

    render(
      <CreateChannelDialog
        category="Public"
        canEditPostingPolicy
        canEditBotDefaultPermission
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    )

    const advancedToggle = screen.getByTestId(tid.createChannelAdvancedToggle)
    expect(advancedToggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId(tid.channelReadOnlySwitch)).toBeNull()
    expect(screen.queryByTestId(tid.channelBotPermissionSelect)).toBeNull()

    await user.click(advancedToggle)
    expect(advancedToggle).toHaveAttribute("aria-expanded", "true")

    const selectTrigger = screen.getByTestId(tid.channelBotPermissionSelect)
    expect(screen.getByText("Server bots can read and post here")).toBeVisible()
    expect(screen.queryByTestId(tid.channelBotPermissionHelp)).toBeNull()

    await chooseBotPermissionOption(user, selectTrigger, "read")
    expect(screen.getByText("Server bots can read and react here")).toBeVisible()
    expect(screen.queryByTestId(tid.channelBotPermissionHelp)).toBeNull()

    await user.click(screen.getByTestId(tid.channelReadOnlySwitch))
    await chooseBotPermissionOption(user, selectTrigger, "none")
    expect(screen.getByText("Hidden from bots unless granted access")).toBeVisible()
    expect(screen.queryByTestId(tid.channelBotPermissionHelp)).toBeNull()

    // Collapsing Advanced preserves customized settings and summarizes them quietly on the toggle row.
    await user.click(advancedToggle)
    expect(advancedToggle).toHaveAttribute("aria-expanded", "false")
    expect(advancedToggle).toHaveTextContent("Read-only · Bots: No access")
    expect(screen.queryByTestId(tid.channelReadOnlySwitch)).toBeNull()

    await user.type(screen.getByLabelText("Channel name"), "alerts")
    await user.click(screen.getByTestId(tid.createChannelSubmit))
    expect(onCreate).toHaveBeenCalledWith({
      name: "alerts",
      type: "text",
      postingPolicy: "admins_only",
      botDefaultPermission: "none",
    })
  })

  it("omits the Advanced section in create mode when neither permission option can be edited", () => {
    render(
      <CreateChannelDialog
        category="Private"
        canEditPostingPolicy={false}
        canEditBotDefaultPermission={false}
        onClose={vi.fn()}
        onCreate={vi.fn()}
      />,
    )

    expect(screen.queryByTestId(tid.createChannelAdvancedToggle)).toBeNull()
    expect(screen.queryByTestId(tid.channelReadOnlySwitch)).toBeNull()
    expect(screen.queryByTestId(tid.channelBotPermissionSelect)).toBeNull()
    expect(screen.queryByTestId(tid.channelDefaultNotifSelect)).toBeNull()
  })

  it("configures defaultNotificationLevel in create and edit modes including resetting to Server default", async () => {
    const user = setupUser()
    const onCreate = vi.fn()

    const createView = render(
      <CreateChannelDialog
        category="Public"
        serverDefaultNotificationLevel="mentions"
        canEditPostingPolicy
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    )

    const advancedToggle = screen.getByTestId(tid.createChannelAdvancedToggle)
    await user.click(advancedToggle)
    const assertSingleRowLayout = () => {
      for (const [id, triggerId] of [["channel-bot-permission-label", tid.channelBotPermissionSelect], ["channel-default-notif-label", tid.channelDefaultNotifSelect]] as const) {
        const label = document.getElementById(id)
        expect(label).toHaveClass("min-w-0", "truncate")
        expect(label?.parentElement).not.toHaveClass("flex-wrap")
        expect(screen.getByTestId(triggerId)).toHaveClass("shrink-0")
      }
    }
    assertSingleRowLayout()
    const notifTrigger = screen.getByTestId(tid.channelDefaultNotifSelect)
    expect(notifTrigger).toHaveTextContent("Server default")
    expect(notifTrigger).not.toHaveTextContent("Server default (Mentions)")
    expect(screen.getByText("Follows server default (Only @mentions)")).toBeVisible()

    await user.click(notifTrigger)
    const inheritOpt = await screen.findByTestId(tid.channelDefaultNotifOption(CHANNEL_DEFAULT_NOTIFICATION_INHERIT))
    expect(inheritOpt).toHaveTextContent("Server default (Mentions)")
    expect(inheritOpt.closest("[data-slot='select-content']")).toHaveClass("w-max", "min-w-(--anchor-width)")
    const allOpt = await screen.findByTestId(tid.channelDefaultNotifOption("all"))
    expect(allOpt).toHaveTextContent("All messages")
    await user.click(allOpt)
    expect(notifTrigger).toHaveTextContent("All")

    await user.click(advancedToggle)
    expect(advancedToggle).toHaveTextContent("Notifications: All")

    await user.type(screen.getByLabelText("Channel name"), "announcements")
    await user.click(screen.getByTestId(tid.createChannelSubmit))
    expect(onCreate).toHaveBeenCalledWith({
      name: "announcements",
      type: "text",
      postingPolicy: "everyone",
      botDefaultPermission: "write",
      defaultNotificationLevel: "all",
    })
    createView.unmount()

    const onEdit = vi.fn()
    render(
      <CreateChannelDialog
        category="Public"
        serverDefaultNotificationLevel="mentions"
        initial={{
          name: "announcements",
          type: "text",
          postingPolicy: "everyone",
          botDefaultPermission: "write",
          defaultNotificationLevel: "all",
        }}
        canEditPostingPolicy
        onClose={vi.fn()}
        onCreate={onEdit}
      />,
    )
    assertSingleRowLayout()
    await user.click(screen.getByTestId(tid.channelBotPermissionSelect))
    expect((await screen.findByTestId(tid.channelBotPermissionOption("write"))).closest("[data-slot='select-content']")).toHaveClass("w-max", "min-w-(--anchor-width)")
    await user.keyboard("{Escape}")
    const editTrigger = screen.getByTestId(tid.channelDefaultNotifSelect)
    expect(editTrigger).toHaveTextContent("All")
    await chooseSelectOption(
      user,
      editTrigger,
      tid.channelDefaultNotifOption(CHANNEL_DEFAULT_NOTIFICATION_INHERIT),
    )
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(onEdit).toHaveBeenCalledWith({
      name: "announcements",
      type: "text",
      postingPolicy: "everyone",
      botDefaultPermission: "write",
      defaultNotificationLevel: null,
    })
  })

  it("lets the user switch channel type to Forum before creating", async () => {
    const user = setupUser()
    const onCreate = vi.fn()
    render(
      <CreateChannelDialog
        category="General"
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    )

    await user.click(screen.getByRole("radio", { name: /Forum/i }))
    await user.type(screen.getByLabelText("Channel name"), "ideas")
    await user.click(screen.getByTestId(tid.createChannelSubmit))

    expect(onCreate).toHaveBeenCalledWith({ name: "ideas", type: "forum" })
  })

  it("localizes create and edit dialog titles with and without category", () => {
    try {
      for (const locale of ["en", "zh-CN"] as const) {
        setLocale(locale, { reload: false })
        const createPlain = render(<CreateChannelDialog category="" onClose={vi.fn()} onCreate={vi.fn()} />)
        expect(screen.getByText(m.community_settings_channel_create_new_title())).toBeInTheDocument()
        createPlain.unmount()

        const editPlain = render(
          <CreateChannelDialog
            category=""
            initial={{ name: "general", type: "text" }}
            onClose={vi.fn()}
            onCreate={vi.fn()}
          />,
        )
        expect(screen.getByText(m.community_channels_edit_channel())).toBeInTheDocument()
        editPlain.unmount()

        const editCategorized = render(
          <CreateChannelDialog
            category="Ops"
            initial={{ name: "general", type: "text" }}
            onClose={vi.fn()}
            onCreate={vi.fn()}
          />,
        )
        expect(
          screen.getByText(m.community_settings_channel_create_edit_in_category({ category: "Ops" })),
        ).toBeInTheDocument()
        editCategorized.unmount()
      }
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
