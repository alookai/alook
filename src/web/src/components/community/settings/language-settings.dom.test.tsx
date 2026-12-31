import { setLocale } from "#paraglide/runtime"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { tid } from "@/lib/community/testids"
import {
  ACTIVE_LOCALES,
  LOCALE_COOKIE_NAME,
  LOCALE_ENDONYMS,
  LOCALE_STORAGE_KEY,
  type ApplyLocalePreferenceOptions,
} from "@/lib/i18n/locale"
import { LanguageSettings } from "./language-settings"
import { UserSettings } from "./user-settings"

const state = vi.hoisted(() => ({
  localeTrackEvent: vi.fn(),
  applyLocaleCalls: [] as Array<{ pref: string; surface?: string }>,
}))

vi.mock("@/lib/i18n/locale", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/i18n/locale")>()
  return {
    ...actual,
    applyLocalePreference: (
      nextPreference: string,
      options?: ApplyLocalePreferenceOptions,
    ) => {
      state.applyLocaleCalls.push({ pref: nextPreference, surface: options?.surface })
      return actual.applyLocalePreference(nextPreference, {
        ...options,
        reload: false,
        trackEvent: state.localeTrackEvent,
      })
    },
  }
})

vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => "desktop",
  useIsMobile: () => false,
}))
vi.mock("@/hooks/community/use-billing", () => ({ useBilling: () => ({}) }))
vi.mock("@/components/community/billing/billing-sheet", () => ({ BillingContent: () => null }))

function resetLocaleState() {
  setLocale("en", { reload: false })
  window.localStorage.removeItem(LOCALE_STORAGE_KEY)
  document.cookie = `${LOCALE_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`
}

beforeEach(() => {
  state.localeTrackEvent.mockReset()
  state.applyLocaleCalls.length = 0
  resetLocaleState()
})

afterEach(() => {
  vi.restoreAllMocks()
  resetLocaleState()
})

async function clickOption(option: HTMLElement) {
  fireEvent.pointerDown(option)
  fireEvent.pointerUp(option)
  fireEvent.click(option)
  await act(async () => {})
}

describe("LanguageSettings", () => {
  it("renders dual-column endonym and muted localized labels in English and persists selection", async () => {
    const view = render(<LanguageSettings />)
    const trigger = screen.getByTestId(tid.settingsLanguageSelect)
    expect(trigger).toHaveAccessibleName("Display language")
    expect(trigger).toHaveTextContent("Auto")

    fireEvent.click(trigger)
    await act(async () => {})
    const options = screen.getAllByRole("option")
    expect(options).toHaveLength(1 + ACTIVE_LOCALES.length)

    // Auto -> "Auto" + "Follow browser"
    expect(options[0]).toHaveTextContent("Auto")
    expect(options[0]).toHaveTextContent("Follow browser")

    // English -> "English" with NO duplicate secondary label when active locale is en
    expect(options[1]).toHaveTextContent("English")
    expect(options[1]!.querySelectorAll("span > span")).toHaveLength(1)

    // Simplified Chinese -> endonym + English secondary label
    expect(options[2]).toHaveTextContent(LOCALE_ENDONYMS["zh-CN"])
    expect(options[2]).toHaveTextContent("Simplified Chinese")

    // Traditional Chinese -> endonym + English secondary label
    expect(options[3]).toHaveTextContent(LOCALE_ENDONYMS["zh-TW"])
    expect(options[3]).toHaveTextContent("Traditional Chinese")

    // Re-selecting the active Auto option is a no-op
    await clickOption(options[0]!)
    expect(state.applyLocaleCalls).toEqual([])

    // Selecting Simplified Chinese persists cookie + localStorage and emits telemetry
    fireEvent.click(trigger)
    await act(async () => {})
    await clickOption(screen.getAllByRole("option")[2]!)
    expect(state.applyLocaleCalls).toEqual([{ pref: "zh-CN", surface: "language_settings" }])
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("zh-CN")
    expect(document.cookie).toContain(`${LOCALE_COOKIE_NAME}=zh-CN`)
    expect(trigger).toHaveTextContent(LOCALE_ENDONYMS["zh-CN"])
    expect(state.localeTrackEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "i18n.locale_switch",
      surface: "language_settings",
      target: "zh-cn",
      outcome: "ok",
    }))

    // Selecting Auto clears both localStorage and explicit cookie override
    state.applyLocaleCalls.length = 0
    fireEvent.click(trigger)
    await act(async () => {})
    await clickOption(screen.getAllByRole("option")[0]!)
    expect(state.applyLocaleCalls).toEqual([{ pref: "auto", surface: "language_settings" }])
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull()
    expect(document.cookie).not.toContain(`${LOCALE_COOKIE_NAME}=zh-CN`)
    expect(trigger).toHaveTextContent("Auto")

    view.unmount()
  })

  it("renders dual-column labels in zh-CN and omits duplicate Simplified Chinese secondary", async () => {
    setLocale("zh-CN", { reload: false })
    const view = render(<LanguageSettings />)
    const trigger = screen.getByTestId(tid.settingsLanguageSelect)
    expect(trigger).toHaveAccessibleName("\u663e\u793a\u8bed\u8a00")
    expect(trigger).toHaveTextContent("\u81ea\u52a8")

    fireEvent.click(trigger)
    await act(async () => {})
    const options = screen.getAllByRole("option")
    expect(options).toHaveLength(1 + ACTIVE_LOCALES.length)

    // Auto -> localized primary + localized secondary
    expect(options[0]).toHaveTextContent("\u81ea\u52a8")
    expect(options[0]).toHaveTextContent("\u8ddf\u968f\u6d4f\u89c8\u5668")

    // English -> Endonym "English" + zh-CN secondary
    expect(options[1]).toHaveTextContent("English")
    expect(options[1]).toHaveTextContent("\u82f1\u8bed")

    // Simplified Chinese -> Endonym only, no duplicate secondary when active locale is zh-CN
    expect(options[2]).toHaveTextContent(LOCALE_ENDONYMS["zh-CN"])
    expect(options[2]!.querySelectorAll("span > span")).toHaveLength(1)

    // Traditional Chinese -> Endonym + zh-CN secondary
    expect(options[3]).toHaveTextContent(LOCALE_ENDONYMS["zh-TW"])
    expect(options[3]).toHaveTextContent("\u7e41\u4f53\u4e2d\u6587")

    view.unmount()
  })

  it("renders dual-column labels in zh-TW and omits duplicate Traditional Chinese secondary", async () => {
    setLocale("zh-TW", { reload: false })
    const view = render(<LanguageSettings />)
    const trigger = screen.getByTestId(tid.settingsLanguageSelect)
    expect(trigger).toHaveAccessibleName("\u986f\u793a\u8a9e\u8a00")
    expect(trigger).toHaveTextContent("\u81ea\u52d5")

    fireEvent.click(trigger)
    await act(async () => {})
    const options = screen.getAllByRole("option")
    expect(options).toHaveLength(1 + ACTIVE_LOCALES.length)

    // Auto -> Taiwan localized primary + secondary
    expect(options[0]).toHaveTextContent("\u81ea\u52d5")
    expect(options[0]).toHaveTextContent("\u8ddf\u96a8\u700f\u89bd\u5668")

    // English -> Endonym "English" + Taiwan secondary
    expect(options[1]).toHaveTextContent("English")
    expect(options[1]).toHaveTextContent("\u82f1\u6587")

    // Simplified Chinese -> Endonym + Taiwan secondary
    expect(options[2]).toHaveTextContent(LOCALE_ENDONYMS["zh-CN"])
    expect(options[2]).toHaveTextContent("\u7c21\u9ad4\u4e2d\u6587")

    // Traditional Chinese -> Endonym only, no duplicate secondary when active locale is zh-TW
    expect(options[3]).toHaveTextContent(LOCALE_ENDONYMS["zh-TW"])
    expect(options[3]!.querySelectorAll("span > span")).toHaveLength(1)

    view.unmount()
  })

  it("hydrates stored preference deterministically and syncs cross-tab storage updates", () => {
    const ssrHtml = renderToString(<LanguageSettings />)
    expect(ssrHtml).toContain("Display language")
    expect(ssrHtml).toContain("Auto")

    window.localStorage.setItem(LOCALE_STORAGE_KEY, "en")
    const view = render(<LanguageSettings />)
    const trigger = screen.getByTestId(tid.settingsLanguageSelect)
    expect(trigger).toHaveTextContent(LOCALE_ENDONYMS.en)

    fireEvent(window, new StorageEvent("storage", { key: "other-key", newValue: "zh-CN" }))
    expect(trigger).toHaveTextContent(LOCALE_ENDONYMS.en)

    window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN")
    fireEvent(window, new StorageEvent("storage", { key: LOCALE_STORAGE_KEY, newValue: "zh-CN" }))
    expect(trigger).toHaveTextContent(LOCALE_ENDONYMS["zh-CN"])

    window.localStorage.removeItem(LOCALE_STORAGE_KEY)
    fireEvent(window, new StorageEvent("storage", { key: null, newValue: null }))
    expect(trigger).toHaveTextContent("Auto")

    view.unmount()
  })
})

describe("UserSettings standalone Language tab", () => {
  it("places Language directly below Appearance and opens LanguageSettings via initialTab or tab click", async () => {
    const owner = await createCommunityQueryOwner()
    const baseProps = {
      billingEnabled: true,
      onClose: vi.fn(),
      userId: "viewer",
      userName: "Gus",
      userEmail: "gus@alook.ai",
      aboutMe: "Building Alook",
      avatar: "G",
      statusEmoji: null,
      statusText: null,
      onSave: vi.fn(),
      onAccountDeleted: vi.fn(async () => {}),
    }

    const view = render(
      <CommunityTestProvider client={owner.client} registry={owner.registry}>
        <UserSettings {...baseProps} initialTab="language" />
      </CommunityTestProvider>,
    )

    const tabs = view.getAllByRole("tab")
    const tabTestIds = tabs.map((tab) => tab.getAttribute("data-testid"))
    const appearanceIdx = tabTestIds.indexOf(tid.settingsTab("appearance"))
    const languageIdx = tabTestIds.indexOf(tid.settingsTab("language"))
    expect(appearanceIdx).toBeGreaterThanOrEqual(0)
    expect(languageIdx).toBe(appearanceIdx + 1)

    const languageTab = view.getByTestId(tid.settingsTab("language"))
    expect(languageTab).toHaveAttribute("aria-selected", "true")
    expect(languageTab).toHaveTextContent("Language")
    expect(view.getByRole("heading", { level: 1 })).toHaveTextContent("Language")
    expect(view.getByTestId(tid.settingsLanguageSelect)).toBeVisible()

    // Switch to Appearance and back to Language
    fireEvent.click(view.getByTestId(tid.settingsTab("appearance")))
    expect(view.getByTestId(tid.settingsTab("appearance"))).toHaveAttribute("aria-selected", "true")
    fireEvent.click(languageTab)
    expect(languageTab).toHaveAttribute("aria-selected", "true")
    expect(view.getByTestId(tid.settingsLanguageSelect)).toBeVisible()

    view.unmount()
  })
})
