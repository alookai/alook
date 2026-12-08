import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, setupUser } from "@/test/react-dom-harness"
import { QueryClient } from "@tanstack/react-query"
import { CommunityTestProvider } from "@/test/community-owner-fixture"

vi.mock("./settings-shell.module.css", () => ({ default: { shell: "settings-shell" } }))

vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({ bots: [] }),
}))

vi.mock("@/hooks/community/use-notification-settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-notification-settings")>()
  return {
    ...actual,
    useBotNotificationSetting: () => ({ data: undefined, isError: false, isLoading: false }),
    useSetBotNotificationSetting: () => ({ mutate: vi.fn(), isPending: false }),
  }
})

import { SettingsNotifications } from "./server-settings"

describe("SettingsNotifications server default", () => {
  const onSetLevel = vi.fn()

  beforeEach(() => {
    onSetLevel.mockReset()
  })

  it("shows All Messages for no setting row and sends the first explicit choice", async () => {
    const user = setupUser()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(createElement(SettingsNotifications, {
      serverId: "server_no_setting",
      level: undefined,
      onSetLevel,
    }), { wrapper: ({ children }) => createElement(CommunityTestProvider, { client }, children) })

    const all = screen.getByRole("radio", { name: /Every message/ })
    const mentions = screen.getByRole("radio", { name: /Mentions only/ })
    expect(all).toHaveAttribute("aria-checked", "true")
    expect(mentions).toHaveAttribute("aria-checked", "false")
    expect(screen.getByText("Only alert when someone mentions @you or replies")).toBeInTheDocument()
    expect(screen.queryByText(/marks older unread/i)).toBeNull()

    await user.click(mentions)
    expect(onSetLevel).toHaveBeenCalledOnce()
    expect(onSetLevel).toHaveBeenCalledWith("Only @mentions")
  })
})
