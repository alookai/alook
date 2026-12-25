import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, within } from "@/test/react-dom-harness"
import {
  getMessageChainFoldEnabled,
  messageChainFoldStorageKey,
  syncMessageChainFoldFromStorage,
} from "@/lib/community/messages/message-chain-fold-preference"
import { tid } from "@/lib/community/testids"
import {
  PERSONAL_APPEARANCE_STORAGE_KEY,
  THEME_SWITCHING_ATTR,
  readPersonalAppearance,
  resetPersonalAppearanceCacheForTest,
} from "@/lib/theme/personal-appearance"
import { TEXT_SCALE_ATTR, TEXT_SCALE_STORAGE_KEY } from "@/lib/theme/text-scale"
import { AppearanceSettings } from "./appearance-settings"

const state = vi.hoisted(() => ({
  theme: "system" as string | undefined,
  setTheme: vi.fn(),
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({
    theme: state.theme,
    setTheme: state.setTheme,
  }),
}))

beforeEach(() => {
  state.theme = "system"
  state.setTheme.mockReset()
  document.documentElement.removeAttribute(TEXT_SCALE_ATTR)
  document.documentElement.removeAttribute(THEME_SWITCHING_ATTR)
  window.localStorage.removeItem(TEXT_SCALE_STORAGE_KEY)
  window.localStorage.removeItem(PERSONAL_APPEARANCE_STORAGE_KEY)
  window.localStorage.removeItem(messageChainFoldStorageKey())
  resetPersonalAppearanceCacheForTest()
  syncMessageChainFoldFromStorage(null, null)
})

afterEach(() => {
  document.documentElement.removeAttribute(TEXT_SCALE_ATTR)
  document.documentElement.removeAttribute(THEME_SWITCHING_ATTR)
  window.localStorage.removeItem(TEXT_SCALE_STORAGE_KEY)
  window.localStorage.removeItem(PERSONAL_APPEARANCE_STORAGE_KEY)
  window.localStorage.removeItem(messageChainFoldStorageKey())
  resetPersonalAppearanceCacheForTest()
  syncMessageChainFoldFromStorage(null, null)
})

it("renders Theme -> Palette -> Settings Form using shared ThemePackSwatch and UI Tabs without server-only packs", () => {
  const view = render(<AppearanceSettings />)
  expect(screen.queryByRole("button", { name: "Shipmas" })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "AI Builders" })).not.toBeInTheDocument()

  const themeGroup = screen.getByRole("group", { name: "Theme" })
  const modeButtons = within(themeGroup).getAllByRole("button")
  expect(modeButtons).toHaveLength(3)
  expect(modeButtons.map((btn) => btn.textContent?.trim())).toEqual(["System", "Light", "Dark"])
  expect(screen.getByRole("button", { name: "System" })).toHaveAttribute("aria-pressed", "true")

  fireEvent.click(screen.getByRole("button", { name: "Dark" }))
  expect(state.setTheme).toHaveBeenCalledExactlyOnceWith("dark")
  expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
  state.theme = "dark"
  view.rerender(<AppearanceSettings />)
  expect(screen.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true")

  const paletteGroup = screen.getByRole("radiogroup", { name: "Color palette" })
  expect(within(paletteGroup).getAllByRole("radio")).toHaveLength(6)
  expect(within(paletteGroup).queryByText("AL-01")).not.toBeInTheDocument()
  const terracottaRadio = screen.getByTestId(tid.appearancePresetOption("terracotta"))
  fireEvent.click(terracottaRadio)
  expect(terracottaRadio).toHaveAttribute("aria-checked", "true")
  expect(readPersonalAppearance().preset).toBe("terracotta")

  const policyList = screen.getByRole("tablist", { name: "Server themes" })
  expect(within(policyList).getAllByRole("tab").map((tab) => tab.textContent?.trim())).toEqual([
    "Follow",
    "Accent",
    "Personal",
  ])
  const accentOnlyTab = screen.getByTestId(tid.appearanceServerPolicyOption("accent-only"))
  fireEvent.click(accentOnlyTab)
  expect(accentOnlyTab).toHaveAttribute("aria-selected", "true")
  expect(readPersonalAppearance().serverPolicy).toBe("accent-only")

  const styleList = screen.getByRole("tablist", { name: "Style" })
  expect(within(styleList).getAllByRole("tab")).toHaveLength(2)
  const cleanWarmTab = screen.getByTestId(tid.appearanceStyleOption("clean-warm"))
  fireEvent.click(cleanWarmTab)
  expect(cleanWarmTab).toHaveAttribute("aria-selected", "true")
  expect(readPersonalAppearance().stylePack).toBe("clean-warm")
})

it("updates root text scale from the Text size Tabs control", () => {
  render(<AppearanceSettings />)
  const textSizeList = screen.getByRole("tablist", { name: "Text size" })
  expect(within(textSizeList).getAllByRole("tab")).toHaveLength(4)
  expect(within(textSizeList).getByRole("tab", { name: "Default" })).toHaveAttribute("aria-selected", "true")

  fireEvent.click(within(textSizeList).getByRole("tab", { name: "Large" }))
  expect(document.documentElement.getAttribute(TEXT_SCALE_ATTR)).toBe("large")
  expect(within(textSizeList).getByRole("tab", { name: "Large" })).toHaveAttribute("aria-selected", "true")
})

it("toggles local Hide intermediate replies preference with a single switch", () => {
  render(<AppearanceSettings />)
  const toggle = screen.getByRole("switch", { name: "Hide intermediate replies" })
  expect(toggle).toBe(screen.getByTestId(tid.appearanceMessageChainFold))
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
