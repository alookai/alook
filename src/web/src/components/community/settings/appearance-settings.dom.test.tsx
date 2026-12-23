import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, within } from "@/test/react-dom-harness"
import {
  getMessageChainFoldEnabled,
  messageChainFoldStorageKey,
  syncMessageChainFoldFromStorage,
} from "@/lib/community/messages/message-chain-fold-preference"
import { tid } from "@/lib/community/testids"
import { TEXT_SCALE_ATTR, TEXT_SCALE_STORAGE_KEY } from "@/lib/theme/text-scale"
import { AppearanceSettings } from "./appearance-settings"

const state = vi.hoisted(() => ({
  theme: "system" as string | undefined,
  setTheme: vi.fn(),
}))

vi.mock("next-themes", () => ({ useTheme: () => ({ theme: state.theme, setTheme: state.setTheme }) }))

beforeEach(() => {
  state.theme = "system"
  state.setTheme.mockReset()
  document.documentElement.removeAttribute(TEXT_SCALE_ATTR)
  window.localStorage.removeItem(TEXT_SCALE_STORAGE_KEY)
  window.localStorage.removeItem(messageChainFoldStorageKey())
  syncMessageChainFoldFromStorage(null, null)
})

afterEach(() => {
  document.documentElement.removeAttribute(TEXT_SCALE_ATTR)
  window.localStorage.removeItem(TEXT_SCALE_STORAGE_KEY)
  window.localStorage.removeItem(messageChainFoldStorageKey())
  syncMessageChainFoldFromStorage(null, null)
})

it("exposes only default Light, Dark, and System theme choices without server theme styles", () => {
  const view = render(<AppearanceSettings />)
  expect(screen.queryByRole("group", { name: "Style" })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Shipmas" })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "AI Builders" })).not.toBeInTheDocument()

  const group = screen.getByRole("group", { name: "Theme" })
  expect(within(group).getAllByRole("button")).toHaveLength(3)
  expect(screen.getByRole("button", { name: "Light" })).toBeEnabled()
  expect(screen.getByRole("button", { name: "Dark" })).toBeEnabled()
  expect(screen.getByRole("button", { name: "System" })).toBeEnabled()
  expect(screen.getByRole("button", { name: "System" })).toHaveAttribute("aria-pressed", "true")

  fireEvent.click(screen.getByRole("button", { name: "Dark" }))
  expect(state.setTheme).toHaveBeenCalledExactlyOnceWith("dark")
  state.theme = "dark"
  view.rerender(<AppearanceSettings />)
  expect(screen.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true")
  expect(screen.getByRole("button", { name: "System" })).toHaveAttribute("aria-pressed", "false")
})

it("updates root text scale preference from the Text size group", () => {
  render(<AppearanceSettings />)
  const textSizeGroup = screen.getByRole("group", { name: "Text size" })
  expect(within(textSizeGroup).getAllByRole("button")).toHaveLength(4)
  expect(within(textSizeGroup).getByRole("button", { name: "Default" })).toHaveAttribute("aria-pressed", "true")

  fireEvent.click(within(textSizeGroup).getByRole("button", { name: "Large" }))
  expect(document.documentElement.getAttribute(TEXT_SCALE_ATTR)).toBe("large")
  expect(within(textSizeGroup).getByRole("button", { name: "Large" })).toHaveAttribute("aria-pressed", "true")
})

it("toggles local Hide intermediate replies preference with a single switch", () => {
  render(<AppearanceSettings />)
  const toggle = screen.getByRole("switch", { name: "Hide intermediate replies" })
  expect(toggle).toBe(screen.getByTestId(tid.appearanceMessageChainFold))
  expect(screen.getByText("Fold back-and-forth replies from others into one row above the latest reply.")).toBeInTheDocument()
  expect(toggle).toHaveAttribute("aria-checked", "true")
  expect(getMessageChainFoldEnabled()).toBe(true)

  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute("aria-checked", "false")
  expect(getMessageChainFoldEnabled()).toBe(false)
  expect(window.localStorage.getItem(messageChainFoldStorageKey())).toBe("0")

  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute("aria-checked", "true")
  expect(getMessageChainFoldEnabled()).toBe(true)
  expect(window.localStorage.getItem(messageChainFoldStorageKey())).toBeNull()
})
