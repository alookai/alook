import { beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, within } from "@/test/react-dom-harness"
import { THEME_PACKS, getThemePack, type ThemePackId } from "@/lib/theme/registry"
import { AppearanceSettings } from "./appearance-settings"

const state = vi.hoisted(() => ({
  theme: "system" as string | undefined,
  setTheme: vi.fn(),
  packId: "technostalgia" as ThemePackId,
  setPackId: vi.fn(),
}))

vi.mock("next-themes", () => ({ useTheme: () => ({ theme: state.theme, setTheme: state.setTheme }) }))
vi.mock("@/lib/theme/theme-context", () => ({
  useThemePack: () => {
    const pack = getThemePack(state.packId)
    return {
      packId: state.packId,
      activePackId: state.packId,
      pack,
      activePack: pack,
      packs: THEME_PACKS,
      isAppRoute: true,
      effectiveMode: pack.supportedModes.length === 1 ? pack.supportedModes[0] : "light",
      setPackId: state.setPackId,
    }
  },
}))

beforeEach(() => {
  state.theme = "system"
  state.setTheme.mockReset()
  state.packId = "technostalgia"
  state.setPackId.mockReset()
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

it("renders Technostalgia and Vercel in the Style selector and locks unsupported modes on Vercel", () => {
  const view = render(<AppearanceSettings />)
  const styleGroup = screen.getByRole("group", { name: "Style" })
  expect(within(styleGroup).getAllByRole("button")).toHaveLength(2)
  expect(screen.getByRole("button", { name: "Technostalgia" })).toHaveAttribute("aria-pressed", "true")
  fireEvent.click(screen.getByRole("button", { name: "Vercel" }))
  expect(state.setPackId).toHaveBeenCalledExactlyOnceWith("vercel")

  state.packId = "vercel"
  view.rerender(<AppearanceSettings />)
  expect(screen.getByRole("button", { name: "Vercel" })).toHaveAttribute("aria-pressed", "true")
  expect(screen.getByRole("button", { name: "Light" })).toBeDisabled()
  expect(screen.getByRole("button", { name: "System" })).toBeDisabled()
  expect(screen.getByRole("button", { name: "Dark" })).toBeEnabled()
  expect(screen.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true")
  expect(screen.getByText(/Vercel is a dark-only theme/i)).toBeInTheDocument()
})
