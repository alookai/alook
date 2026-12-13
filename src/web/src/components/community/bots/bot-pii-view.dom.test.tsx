import { beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { BotPiiView } from "./bot-pii-view"

const state = vi.hoisted(() => ({
  botId: "b1",
  bots: null as Array<{ id: string; name: string; machineId: string }> | null,
  viewer: "owner",
  epoch: 0,
  clearPreview: vi.fn(),
  reload: vi.fn(),
  preview: vi.fn(),
  useBotPii: vi.fn(),
  pending: false,
  previewPending: false,
}))
vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({
    bots: state.bots ?? [{ id: state.botId, name: "Preview bot", machineId: "m1" }],
    isPending: false,
    profilesPending: false,
    isError: false,
  }),
}))
vi.mock("@/hooks/community/use-machines", () => ({ useMachines: () => ({ machines: [{ id: "m1", status: "online" }], isPending: false }) }))
vi.mock("@/stores/community/ws", () => ({ useCommunityWsStore: (select: (value: unknown) => unknown) => select({ profileViewerId: state.viewer, profileAccountEpoch: state.epoch }) }))
vi.mock("./bot-pii-chat-action", () => ({ BotPiiChatAction: () => <button>Ask your bot to add a PII filter.</button> }))
vi.mock("@/components/avatar", () => ({ AgentAvatar: () => <span /> }))
vi.mock("@/hooks/community/use-bot-pii", () => ({
  useBotPii: (botId: string, machineId: string, online: boolean) => {
    state.useBotPii(botId, machineId, online)
    return {
      snapshot: { revision: 0, plugins: [] },
      pending: state.pending,
      previewPending: state.previewPending,
      preview: state.preview,
      clearPreview: state.clearPreview,
      reload: state.reload,
    }
  },
}))
beforeEach(() => {
  state.pending = false
  state.previewPending = false
  state.botId = "b1"
  state.bots = null
  state.viewer = "owner"
  state.epoch = 0
  state.reload.mockReset()
  state.clearPreview.mockReset()
  state.preview.mockReset()
  state.useBotPii.mockReset()
})

it("sends only an explicit run and clears a result when input changes", () => {
  render(<BotPiiView />)
  expect(screen.getByRole("textbox")).toBeVisible()
  fireEvent.change(screen.getByLabelText("Original message"), { target: { value: "sample@example.com" } })
  expect(state.clearPreview).toHaveBeenCalledOnce()
  expect(state.preview).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Run test" }))
  expect(state.preview).toHaveBeenCalledWith("sample@example.com")
})

it("clears draft input when switching bots, account epochs, or leaving an inactive view", async () => {
  const page = (active = true) => <ConversationActivityContext.Provider value={active}><BotPiiView /></ConversationActivityContext.Provider>
  const h = render(page())
  const type = () => fireEvent.change(screen.getByLabelText("Original message"), { target: { value: "private draft" } })
  type()
  state.botId = "b2"
  h.rerender(page())
  expect(screen.getByLabelText("Original message")).toHaveValue("")
  type()
  state.epoch = 1
  h.rerender(page())
  expect(screen.getByLabelText("Original message")).toHaveValue("")
  type()
  h.rerender(page(false))
  await waitFor(() => expect(screen.getByLabelText("Original message")).toHaveValue(""))
  expect(state.clearPreview).toHaveBeenCalled()
})

it("shows filters and playground together and spins refresh while waiting", () => {
  const view = render(<BotPiiView />)
  expect(screen.queryByRole("tablist")).toBeNull()
  expect(screen.getByText("Redact sensitive info before your bot sends messages.")).toBeVisible()
  const headings = Array.from(screen.getByRole("region", { name: "Privacy" }).querySelectorAll("h2,h3")).map(heading => heading.textContent)
  expect(headings).toEqual(["Active filters", "Test a message"])
  expect(screen.getByRole("heading", { name: "Test a message", level: 3 })).toBeVisible()
  expect(screen.getByLabelText("Original message")).toBeVisible()
  state.pending = true
  view.rerender(<BotPiiView />)
  const reload = screen.getByRole("button", { name: "Reload filters" })
  expect(reload).toBeDisabled()
  expect(reload).toHaveAttribute("aria-busy", "true")
  expect(reload.querySelector("svg")).toHaveClass("animate-spin", "motion-reduce:animate-none")
  expect(screen.queryByText("Waiting for this machine…")).toBeNull()
  state.previewPending = true
  view.rerender(<BotPiiView />)
  expect(reload).toHaveAttribute("aria-busy", "false")
  expect(reload.querySelector("svg")).not.toHaveClass("animate-spin")
  state.pending = false
  state.previewPending = false
  view.rerender(<BotPiiView />)
  expect(reload).toHaveAttribute("aria-busy", "false")
  expect(reload.querySelector("svg")).not.toHaveClass("animate-spin")
})

it("reloads on an enabled click and ignores clicks while configuration or preview is pending", () => {
  const view = render(<BotPiiView />)
  const reload = screen.getByRole("button", { name: "Reload filters" })
  fireEvent.click(reload)
  expect(state.reload).toHaveBeenCalledOnce()
  state.pending = true
  view.rerender(<BotPiiView />)
  expect(reload).toBeDisabled()
  fireEvent.click(reload)
  expect(state.reload).toHaveBeenCalledOnce()
  state.previewPending = true
  view.rerender(<BotPiiView />)
  fireEvent.click(reload)
  expect(state.reload).toHaveBeenCalledOnce()
  state.pending = false
  state.previewPending = false
  view.rerender(<BotPiiView />)
  expect(reload).toBeEnabled()
  fireEvent.click(reload)
  expect(state.reload).toHaveBeenCalledTimes(2)
})

it("selects requestedBotId directly on mount, handles round-trip overrides without stale state, and falls back if unknown", async () => {
  const user = setupUser()
  state.bots = [
    { id: "b1", name: "Alli", machineId: "m1" },
    { id: "b2", name: "Moose", machineId: "m1" },
  ]
  const onSelectBot = vi.fn()
  const view = render(<BotPiiView requestedBotId="b2" onSelectBot={onSelectBot} />)
  expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Moose")
  expect(state.useBotPii).toHaveBeenCalledWith("b2", "m1", true)
  expect(state.useBotPii).not.toHaveBeenCalledWith("b1", "m1", true)

  // Override b2 -> select b1 via dropdown, sync URL to b1, then deep-link back to b2.
  await user.click(screen.getByTestId("pii-bot-select"))
  await user.click(await screen.findByRole("option", { name: "Alli" }))
  expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
  expect(onSelectBot).toHaveBeenCalledWith("b1")

  view.rerender(<BotPiiView requestedBotId="b1" onSelectBot={onSelectBot} />)
  expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")

  view.rerender(<BotPiiView requestedBotId="b2" onSelectBot={onSelectBot} />)
  expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Moose")

  // Symmetric plain route round-trip: undefined -> select b2 -> ?bot=b1 -> undefined resets to b1.
  view.rerender(<BotPiiView requestedBotId={undefined} onSelectBot={onSelectBot} />)
  expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
  await user.click(screen.getByTestId("pii-bot-select"))
  await user.click(await screen.findByRole("option", { name: "Moose" }))
  expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Moose")
  view.rerender(<BotPiiView requestedBotId="b1" onSelectBot={onSelectBot} />)
  expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
  view.rerender(<BotPiiView requestedBotId={undefined} onSelectBot={onSelectBot} />)
  expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")

  // Unknown requestedBotId falls back to the first owned bot.
  view.rerender(<BotPiiView requestedBotId="missing-bot" onSelectBot={onSelectBot} />)
  expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
})
