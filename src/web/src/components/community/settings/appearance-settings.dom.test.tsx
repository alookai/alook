import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, within } from "@/test/react-dom-harness"
import { getThemePack, type ThemePackDefinition } from "@/lib/theme/registry"
import { TEXT_SCALE_ATTR, TEXT_SCALE_STORAGE_KEY } from "@/lib/theme/text-scale"
import { AppearanceSettings } from "./appearance-settings"

const defaultPack = getThemePack("technostalgia")
const darkOnlyPack: ThemePackDefinition = {
  ...defaultPack,
  id: "dark-only" as ThemePackDefinition["id"],
  label: "Dark Only Mock",
  description: "Dark-only style specimen.",
  supportedModes: ["dark"],
  defaultMode: "dark",
}

const state = vi.hoisted(() => ({
  theme: "system" as string | undefined,
  setTheme: vi.fn(),
  packId: "technostalgia" as const,
  pack: null as ThemePackDefinition | null,
  packs: null as readonly ThemePackDefinition[] | null,
  setPackId: vi.fn(),
}))

vi.mock("next-themes", () => ({ useTheme: () => ({ theme: state.theme, setTheme: state.setTheme }) }))
vi.mock("@/lib/theme/theme-context", () => ({
  useThemePack: () => ({
    packId: state.packId,
    activePackId: state.packId,
    pack: state.pack ?? defaultPack,
    activePack: state.pack ?? defaultPack,
    packs: state.packs ?? [defaultPack],
    isAppRoute: true,
    effectiveMode: state.pack?.supportedModes.length === 1 ? state.pack.supportedModes[0] : "light",
    setPackId: state.setPackId,
  }),
}))

beforeEach(() => {
  state.theme = "system"
  state.setTheme.mockReset()
  state.packId = "technostalgia"
  state.pack = defaultPack
  state.packs = [defaultPack]
  state.setPackId.mockReset()
  document.documentElement.removeAttribute(TEXT_SCALE_ATTR)
  window.localStorage.removeItem(TEXT_SCALE_STORAGE_KEY)
})

afterEach(() => {
  document.documentElement.removeAttribute(TEXT_SCALE_ATTR)
  window.localStorage.removeItem(TEXT_SCALE_STORAGE_KEY)
})

it("keeps all theme choices distinct and changes only the chosen preference", () => {
  const view = render(<AppearanceSettings />)
  const group = screen.getByRole("group", { name: "Theme" })
  expect(within(group).getAllByRole("button")).toHaveLength(3)
  expect(screen.getByRole("button", { name: "System" })).toHaveAttribute("aria-pressed", "true")
  fireEvent.click(screen.getByRole("button", { name: "Dark" }))
  expect(state.setTheme).toHaveBeenCalledExactlyOnceWith("dark")
  state.theme = "dark"
  view.rerender(<AppearanceSettings />)
  expect(screen.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true")
  expect(screen.getByRole("button", { name: "System" })).toHaveAttribute("aria-pressed", "false")
})

it("renders the style selector when multiple theme packs exist and locks unsupported modes", () => {
  state.pack = darkOnlyPack
  state.packs = [defaultPack, darkOnlyPack]
  render(<AppearanceSettings />)

  const styleGroup = screen.getByRole("group", { name: "Style" })
  expect(within(styleGroup).getAllByRole("button")).toHaveLength(2)
  expect(screen.getByRole("button", { name: "Light" })).toBeDisabled()
  expect(screen.getByRole("button", { name: "System" })).toBeDisabled()
  expect(screen.getByRole("button", { name: "Dark" })).toBeEnabled()
  expect(screen.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true")
  expect(screen.getByText(/dark-only theme/i)).toBeInTheDocument()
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
