import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { DmHeader } from "./dm-header"

const dm = {
  id: "dm-1",
  userId: "user-bob",
  name: "Bob",
  discriminator: "0042",
  avatar: "B",
  avatarVersion: 0,
  status: "online" as const,
  preview: "hello",
}

describe("DmHeader notifications", () => {
  it("simplifies 1:1 DM notification choices to Every message and Muted without stale unread copy", async () => {
    const onSetNotifLevel = vi.fn()
    const view = render(createElement(DmHeader, {
      dm,
      notifLevel: "All Messages",
      onSetNotifLevel,
    }))

    const trigger = view.getByRole("button", { name: "Direct message notifications" })
    expect(trigger).toHaveAttribute("data-notif-state", "all")
    expect(trigger.querySelector('[data-notif-indicator="mentions"]')).toBeNull()

    fireEvent.click(trigger)
    const everyMessage = await view.findByRole("menuitemradio", { name: /Every message/ })
    const muted = view.getByRole("menuitemradio", { name: /Muted/ })
    expect(everyMessage).toHaveAttribute("aria-checked", "true")
    expect(muted).toHaveAttribute("aria-checked", "false")
    expect(view.queryByRole("menuitemradio", { name: /Mentions only/i })).toBeNull()
    expect(screen.queryByText(/clear existing unread/i)).toBeNull()

    fireEvent.click(muted)
    expect(onSetNotifLevel).toHaveBeenCalledExactlyOnceWith("Nothing")
  })

  it("handles legacy Only @mentions DM rows gracefully and allows migrating to Every message or Muted", async () => {
    const onSetNotifLevel = vi.fn()
    const view = render(createElement(DmHeader, {
      dm,
      notifLevel: "Only @mentions",
      onSetNotifLevel,
    }))

    const trigger = view.getByRole("button", { name: "Direct message notifications" })
    expect(trigger).toHaveAttribute("data-notif-state", "mentions")
    expect(trigger.querySelector('[data-notif-indicator="mentions"]')).not.toBeNull()

    fireEvent.click(trigger)
    expect(await view.findByText(/Currently set to replies only/i)).toBeInTheDocument()
    const everyMessage = view.getByRole("menuitemradio", { name: /Every message/ })
    const muted = view.getByRole("menuitemradio", { name: /Muted/ })
    expect(everyMessage).toHaveAttribute("aria-checked", "false")
    expect(muted).toHaveAttribute("aria-checked", "false")
    expect(view.queryByRole("menuitemradio", { name: /Mentions only/i })).toBeNull()

    fireEvent.click(everyMessage)
    expect(onSetNotifLevel).toHaveBeenCalledExactlyOnceWith("All Messages")
  })

  it("renders localized muted notification tooltip when DM is muted", async () => {
    const m = await import("#paraglide/messages")
    const { setLocale } = await import("#paraglide/runtime")
    setLocale("zh-CN", { reload: false })
    try {
      const view = render(createElement(DmHeader, {
        dm,
        notifLevel: "Nothing",
        onSetNotifLevel: vi.fn(),
      }))
      const trigger = view.getByRole("button", { name: m.community_channels_dm_notifications_aria() })
      expect(trigger).toHaveAttribute("data-notif-state", "muted")
      view.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
