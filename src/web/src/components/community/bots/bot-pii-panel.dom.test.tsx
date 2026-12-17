import { expect, it, vi } from "vitest"
import { act, render, screen, within, setupUser } from "@/test/react-dom-harness"
import { BotPiiPanel } from "./bot-pii-panel"

vi.mock("@/components/avatar", () => ({ AgentAvatar: ({ seed, avatarUrl }: { seed: string; avatarUrl?: string }) => <span data-testid="bot-avatar" data-seed={seed} data-image={avatarUrl} /> }))

it("pairs the selected bot name with its own avatar", () => {
  render(<BotPiiPanel bots={[{ id: "bot-1", name: "Alli", image: "/alli.png" }]} selectedId="bot-1" onSelect={vi.fn()}><p>Filters</p></BotPiiPanel>)
  expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
  expect(screen.getByTestId("bot-avatar")).toHaveAttribute("data-seed", "bot-1")
  expect(screen.getByTestId("bot-avatar")).toHaveAttribute("data-image", "/alli.png")
})

it("renders the bot selector and pipeline directly under the Privacy section without a single-item tab bar", async () => {
  const user = setupUser()
  const onSelect = vi.fn()
  const view = render(<BotPiiPanel bots={[{ id: "a", name: "First" }, { id: "b", name: "Second" }]} selectedId="a" onSelect={onSelect}><p>Pipeline content</p></BotPiiPanel>)
  const region = screen.getByRole("region", { name: "Privacy" })
  expect(screen.queryByRole("tablist")).toBeNull()
  const opening = within(region).getByText("Checks outgoing messages, files, and images on your computer and blocks anything that matches.")
  expect(opening).toBeVisible()
  expect(opening.textContent!.trim().split(/\s+/).length).toBeLessThanOrEqual(20)
  expect(region.textContent).not.toMatch(/redact|hide|ocr|pixel|doesn['’]t scan/i)
  const localInfoTrigger = within(region).getByRole("button", { name: "Local only" })
  await user.click(localInfoTrigger)
  expect(await screen.findByText("How local checks work")).toBeVisible()
  expect(screen.getByText("Runs on your computer — Alook servers never see your rules.")).toBeVisible()
  expect(screen.getByText("Checks outgoing messages, files, and images, and stops the send if a filter matches.")).toBeVisible()
  await user.keyboard("{Escape}")
  const selector = within(region).getByTestId("pii-bot-select")
  expect(view.container.querySelector("header")).not.toContainElement(selector)
  expect(within(region).getByText("Pipeline content")).toBeVisible()
  await user.click(selector)
  await user.click(await screen.findByRole("option", { name: "Second" }))
  expect(onSelect).toHaveBeenCalledWith("b")
})

it("keeps pointer selection valid when opening waits for the browser animation frame", async () => {
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.set(++frameId, callback); return frameId })
  const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id) })
  const user = setupUser()
  const onSelect = vi.fn()
  const view = render(<BotPiiPanel bots={[{ id: "a", name: "First" }, { id: "b", name: "Second" }]} selectedId="a" onSelect={onSelect}><p>Pipeline content</p></BotPiiPanel>)
  try {
    const region = screen.getByRole("region", { name: "Privacy" })
    const selector = within(region).getByRole("combobox", { name: "Bot" })
    await user.click(selector)
    expect(frames.size).toBeGreaterThan(0)
    expect(selector).toHaveAttribute("aria-expanded", "false")
    expect(() => screen.getByRole("option", { name: "Second" })).toThrow()
    expect(onSelect).not.toHaveBeenCalled()
    await act(async () => {
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback(performance.now())
    })
    const second = await screen.findByRole("option", { name: "Second" })
    expect(selector).toHaveAttribute("aria-expanded", "true")
    await user.click(second)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("b")
  } finally {
    view.unmount()
    frames.clear()
    cancel.mockRestore()
    request.mockRestore()
  }
})


it("renders the Privacy empty state without a redundant single-item tab list", () => {
  render(<BotPiiPanel bots={[]} selectedId="" onSelect={vi.fn()}><p>Filters</p></BotPiiPanel>)
  expect(screen.queryByRole("tablist")).toBeNull()
  expect(screen.getByRole("heading", { name: "Privacy", level: 1 }).parentElement).toHaveClass("max-sm:sr-only")
  expect(screen.getByRole("heading", { name: "Create a bot first" })).toBeVisible()
  expect(document.querySelector('[data-slot="scroll-area-viewport"]')).toHaveClass("scroll-fade-y", "scroll-fade-4")
})
