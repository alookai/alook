import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, setupUser } from "@/test/react-dom-harness"
import { CommunityModuleRouteContext } from "@/contexts/community/module-route"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import MePrivacyPage from "./me-privacy-route"

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  goBackMobile: vi.fn(),
  useBotPii: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(""),
}))

vi.mock("@/stores/community", () => ({
  useUiHandlers: () => ({ goBackMobile: mocks.goBackMobile }),
}))

vi.mock("@/stores/community/ws", () => ({
  useCommunityWsStore: (select: (value: unknown) => unknown) => select({ profileViewerId: "owner-1", profileAccountEpoch: 0 }),
}))

vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({
    bots: [
      { id: "bot-alli", name: "Alli", machineId: "m1" },
      { id: "bot-moose", name: "Moose", machineId: "m1" },
    ],
    isPending: false,
    profilesPending: false,
    isError: false,
  }),
}))

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({ machines: [{ id: "m1", status: "online" }], isPending: false }),
}))

vi.mock("@/hooks/community/use-bot-pii", () => ({
  useBotPii: (botId: string, machineId: string, online: boolean) => {
    mocks.useBotPii(botId, machineId, online)
    return {
      snapshot: { revision: 0, plugins: [] },
      pending: false,
      previewPending: false,
      preview: vi.fn(),
      clearPreview: vi.fn(),
      reload: vi.fn(),
      setEnabled: vi.fn(),
      remove: vi.fn(),
    }
  },
}))

vi.mock("./bot-pii-chat-action", () => ({ BotPiiChatAction: () => <button type="button">Add filter with bot</button> }))
vi.mock("@/components/avatar", () => ({ AgentAvatar: () => <span /> }))

function renderAt(href: string) {
  return (
    <CommunityRouteContext.Provider value={{ navigation: { push: mocks.push, replace: mocks.replace } } as never}>
      <CommunityModuleRouteContext.Provider value={{ href, routeCommitted: true }}>
        <MePrivacyPage />
      </CommunityModuleRouteContext.Provider>
    </CommunityRouteContext.Provider>
  )
}

describe("MePrivacyPage", () => {
  beforeEach(() => {
    mocks.replace.mockReset()
    mocks.push.mockReset()
    mocks.goBackMobile.mockReset()
    mocks.useBotPii.mockReset()
  })

  it("deep-links via ?bot=, syncs URL on dropdown switch, and honors revisiting the original ?bot= without stale override", async () => {
    const user = setupUser()
    const view = render(renderAt("/c/me/privacy?bot=bot-moose"))

    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Moose")
    expect(mocks.useBotPii).toHaveBeenCalledWith("bot-moose", "m1", true)
    expect(screen.getByRole("heading", { name: "Active filters", level: 3 })).toBeVisible()

    // Switch manually from Moose to Alli -> router.replace updates URL.
    await user.click(screen.getByTestId("pii-bot-select"))
    await user.click(await screen.findByRole("option", { name: "Alli" }))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/privacy?bot=bot-alli")

    // Router publishes ?bot=bot-alli, then user navigates/deep-links back to ?bot=bot-moose.
    view.rerender(renderAt("/c/me/privacy?bot=bot-alli"))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")

    view.rerender(renderAt("/c/me/privacy?bot=bot-moose"))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Moose")
    view.unmount()
  })

  it("handles plain /c/me/privacy and unknown ?bot= fallback cleanly", async () => {
    const user = setupUser()
    const view = render(renderAt("/c/me/privacy"))

    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
    await user.click(screen.getByTestId("pii-bot-select"))
    await user.click(await screen.findByRole("option", { name: "Moose" }))
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/privacy?bot=bot-moose")

    view.rerender(renderAt("/c/me/privacy?bot=bot-moose"))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Moose")

    view.rerender(renderAt("/c/me/privacy"))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")

    view.rerender(renderAt("/c/me/privacy?bot=deleted-bot"))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
    view.unmount()
  })
})
