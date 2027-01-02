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
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { UserSettings } from "@/components/community/settings/user-settings"
import { LandingLanguageToggle, LanguageSwitcherButton } from "./language-switcher"

const state = vi.hoisted(() => ({
  localeTrackEvent: vi.fn(),
  applyLocaleCalls: [] as Array<{ pref: string; surface?: string }>,
  hoverCapable: true,
  localeOverride: null as string | null,
}))

vi.mock("#paraglide/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#paraglide/runtime")>()
  return {
    ...actual,
    getLocale: () => (state.localeOverride ?? actual.getLocale()) as ReturnType<typeof actual.getLocale>,
  }
})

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

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => state.hoverCapable,
}))
vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => "desktop",
  useIsMobile: () => false,
}))
vi.mock("@/hooks/community/use-billing", () => ({ useBilling: () => ({}) }))
vi.mock("@/components/community/billing/billing-sheet", () => ({ BillingContent: () => null }))

function resetLocaleState() {
  state.localeOverride = null
  setLocale("en", { reload: false })
  state.hoverCapable = true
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

async function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger)
  fireEvent.click(trigger)
  return screen.findByRole("radiogroup")
}

describe("LanguageSwitcherButton", () => {
  it("renders endonyms, muted secondary labels, zero dividers, and persists locale selection", async () => {
    const view = render(
      <LanguageSwitcherButton
        surface="user_settings_header"
        triggerTestId={tid.settingsLanguageSelect}
      />,
    )
    const trigger = screen.getByTestId(tid.settingsLanguageSelect)
    expect(trigger).toHaveAccessibleName("Language")
    expect(trigger).toHaveTextContent("English")

    const list = await openMenu(trigger)
    expect(list.querySelectorAll('hr, [data-slot="separator"]')).toHaveLength(0)

    const options = screen.getAllByRole("radio")
    expect(options).toHaveLength(ACTIVE_LOCALES.length + 1)
    const enIdx = ACTIVE_LOCALES.indexOf("en") + 1
    const zhCnIdx = ACTIVE_LOCALES.indexOf("zh-CN") + 1
    const zhTwIdx = ACTIVE_LOCALES.indexOf("zh-TW") + 1
    const jaIdx = ACTIVE_LOCALES.indexOf("ja") + 1
    const koIdx = ACTIVE_LOCALES.indexOf("ko") + 1

    expect(options[0]).toHaveAttribute("aria-checked", "true")
    expect(options[0]).toHaveTextContent("Auto")
    expect(options[0]).toHaveTextContent("Follow browser")

    // English omits duplicate secondary label when display locale is en
    expect(options[enIdx]).toHaveTextContent("English")
    expect(options[enIdx]!.querySelectorAll("span > span")).toHaveLength(1)

    expect(options[zhCnIdx]).toHaveTextContent(LOCALE_ENDONYMS["zh-CN"])
    expect(options[zhCnIdx]).toHaveTextContent("Simplified Chinese")
    expect(options[zhTwIdx]).toHaveTextContent(LOCALE_ENDONYMS["zh-TW"])
    expect(options[zhTwIdx]).toHaveTextContent("Traditional Chinese")
    expect(options[jaIdx]).toHaveTextContent(LOCALE_ENDONYMS.ja)
    expect(options[jaIdx]).toHaveTextContent("Japanese")
    expect(options[koIdx]).toHaveTextContent(LOCALE_ENDONYMS.ko)
    expect(options[koIdx]).toHaveTextContent("Korean")

    // Roving tabIndex: only the selected radio is a tab stop
    expect(options[0]).toHaveAttribute("tabindex", "0")
    for (let i = 1; i < options.length; i += 1) {
      expect(options[i]).toHaveAttribute("tabindex", "-1")
    }

    // Keyboard navigation from outer popup (current === -1): ArrowUp -> last, ArrowDown -> first
    const popup = list.closest<HTMLElement>("[data-alook-language-popover]")!
    popup.focus()
    fireEvent.keyDown(popup, { key: "ArrowUp" })
    expect(options[options.length - 1]).toHaveFocus()
    popup.focus()
    fireEvent.keyDown(popup, { key: "ArrowDown" })
    expect(options[0]).toHaveFocus()

    // Keyboard roving focus inside radiogroup
    fireEvent.keyDown(popup, { key: "ArrowDown" })
    expect(options[1]).toHaveFocus()
    fireEvent.keyDown(popup, { key: "ArrowUp" })
    expect(options[0]).toHaveFocus()
    fireEvent.keyDown(popup, { key: "End" })
    expect(options[options.length - 1]).toHaveFocus()
    fireEvent.keyDown(popup, { key: "Home" })
    expect(options[0]).toHaveFocus()

    // Re-selecting already-active Auto closes popover and is a no-op
    fireEvent.click(options[0]!)
    await act(async () => {})
    expect(state.applyLocaleCalls).toEqual([])
    expect(screen.queryByRole("radiogroup")).toBeNull()

    // Selecting Simplified Chinese persists cookie + localStorage and emits telemetry
    await openMenu(trigger)
    fireEvent.click(screen.getAllByRole("radio")[zhCnIdx]!)
    await act(async () => {})
    expect(state.applyLocaleCalls).toEqual([
      { pref: "zh-CN", surface: "user_settings_header" },
    ])
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("zh-CN")
    expect(document.cookie).toContain(`${LOCALE_COOKIE_NAME}=zh-CN`)
    expect(trigger).toHaveTextContent(LOCALE_ENDONYMS["zh-CN"])
    expect(state.localeTrackEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "i18n.locale_switch",
      surface: "user_settings_header",
      target: "zh-cn",
      outcome: "ok",
    }))

    // Clicking trigger again while open closes cleanly without double-reopening
    await openMenu(trigger)
    fireEvent.pointerDown(trigger)
    fireEvent.click(trigger)
    await act(async () => {})
    expect(screen.queryByRole("radiogroup")).toBeNull()

    // Clicking outside dismisses the open popover
    await openMenu(trigger)
    fireEvent.pointerDown(document.body)
    await act(async () => {})
    expect(screen.queryByRole("radiogroup")).toBeNull()

    // Selecting Auto clears both localStorage and explicit cookie override
    state.applyLocaleCalls.length = 0
    await openMenu(trigger)
    fireEvent.click(screen.getAllByRole("radio")[0]!)
    await act(async () => {})
    expect(state.applyLocaleCalls).toEqual([
      { pref: "auto", surface: "user_settings_header" },
    ])
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull()
    expect(document.cookie).not.toContain(`${LOCALE_COOKIE_NAME}=zh-CN`)
    expect(trigger).toHaveTextContent("English")

    view.unmount()
  })

  it.each([
    {
      locale: "zh-CN" as const,
      expectedButton: LOCALE_ENDONYMS["zh-CN"],
      expectedAutoPrimary: "\u81ea\u52a8",
      expectedAutoSecondary: "\u8ddf\u968f\u6d4f\u89c8\u5668",
      expectedEnSecondary: "\u82f1\u8bed",
    },
    {
      locale: "zh-TW" as const,
      expectedButton: LOCALE_ENDONYMS["zh-TW"],
      expectedAutoPrimary: "\u81ea\u52d5",
      expectedAutoSecondary: "\u8ddf\u96a8\u700f\u89bd\u5668",
      expectedEnSecondary: "\u82f1\u6587",
    },
    {
      locale: "ja" as const,
      expectedButton: LOCALE_ENDONYMS.ja,
      expectedAutoPrimary: "\u81ea\u52d5",
      expectedAutoSecondary: "\u30d6\u30e9\u30a6\u30b6\u8a2d\u5b9a\u306b\u5f93\u3046",
      expectedEnSecondary: "\u82f1\u8a9e",
    },
    {
      locale: "ko" as const,
      expectedButton: LOCALE_ENDONYMS.ko,
      expectedAutoPrimary: "\uc790\ub3d9",
      expectedAutoSecondary: "\ube0c\ub77c\uc6b0\uc800 \uc124\uc815 \ub530\ub974\uae30",
      expectedEnSecondary: "\uc601\uc5b4",
    },
  ])(
    "omits duplicate secondary label for active locale $locale",
    async ({
      locale,
      expectedButton,
      expectedAutoPrimary,
      expectedAutoSecondary,
      expectedEnSecondary,
    }) => {
      setLocale(locale, { reload: false })
      const view = render(
        <LanguageSwitcherButton triggerTestId={tid.settingsLanguageSelect} />,
      )
      const trigger = screen.getByTestId(tid.settingsLanguageSelect)
      expect(trigger).toHaveTextContent(expectedButton)

      await openMenu(trigger)
      const options = screen.getAllByRole("radio")
      const enIdx = ACTIVE_LOCALES.indexOf("en") + 1
      const selfIdx = ACTIVE_LOCALES.indexOf(locale) + 1

      expect(options[0]).toHaveTextContent(expectedAutoPrimary)
      expect(options[0]).toHaveTextContent(expectedAutoSecondary)
      expect(options[enIdx]).toHaveTextContent("English")
      expect(options[enIdx]).toHaveTextContent(expectedEnSecondary)
      expect(options[selfIdx]).toHaveTextContent(LOCALE_ENDONYMS[locale])
      expect(options[selfIdx]!.querySelectorAll("span > span")).toHaveLength(1)

      view.unmount()
    },
  )

  it("hydrates deterministically on SSR and syncs cross-tab storage updates", () => {
    const ssrHtml = renderToString(
      <LanguageSwitcherButton triggerTestId={tid.settingsLanguageSelect} />,
    )
    expect(ssrHtml).toContain("English")

    window.localStorage.setItem(LOCALE_STORAGE_KEY, "en")
    const view = render(
      <LanguageSwitcherButton triggerTestId={tid.settingsLanguageSelect} />,
    )
    const trigger = screen.getByTestId(tid.settingsLanguageSelect)
    expect(trigger).toHaveTextContent(LOCALE_ENDONYMS.en)

    fireEvent(window, new StorageEvent("storage", { key: "other-key", newValue: "zh-CN" }))
    expect(trigger).toHaveTextContent(LOCALE_ENDONYMS.en)

    window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN")
    fireEvent(
      window,
      new StorageEvent("storage", { key: LOCALE_STORAGE_KEY, newValue: "zh-CN" }),
    )
    expect(trigger).toHaveTextContent(LOCALE_ENDONYMS["zh-CN"])

    window.localStorage.removeItem(LOCALE_STORAGE_KEY)
    fireEvent(window, new StorageEvent("storage", { key: null, newValue: null }))
    expect(trigger).toHaveTextContent(LOCALE_ENDONYMS.en)

    view.unmount()
  })
})

describe("LandingLanguageToggle", () => {
  it.each([
    { surface: "landing_hero", hoverCapable: true },
    { surface: "marketing_nav", hoverCapable: false },
  ])(
    "switches locale with telemetry and URL navigation on $surface (hoverCapable=$hoverCapable)",
    async ({ surface, hoverCapable }) => {
      const assign = vi.fn()
      const origLocation = window.location
      Object.defineProperty(window, "location", {
        configurable: true,
        value: {
          pathname: "/",
          search: "",
          hash: "",
          protocol: "https:",
          assign,
          reload: vi.fn(),
        },
      })
      try {
        state.hoverCapable = hoverCapable
        const view = render(
          <LandingLanguageToggle surface={surface} triggerTestId="landing-lang-trigger" />,
        )
        const trigger = screen.getByTestId("landing-lang-trigger")
        expect(trigger).toHaveAccessibleName("Language")

        await openMenu(trigger)
        const jaIdx = ACTIVE_LOCALES.indexOf("ja") + 1
        fireEvent.click(screen.getAllByRole("radio")[jaIdx]!)
        await act(async () => {})

        expect(state.applyLocaleCalls).toEqual([{ pref: "ja", surface }])
        expect(assign).toHaveBeenCalledWith("/ja")
        expect(state.localeTrackEvent).toHaveBeenCalledWith(expect.objectContaining({
          name: "i18n.locale_switch",
          surface,
          target: "ja",
          outcome: "ok",
        }))
        expect(screen.queryByRole("radiogroup")).toBeNull()

        view.unmount()
      } finally {
        Object.defineProperty(window, "location", { configurable: true, value: origLocation })
      }
    },
  )

  it("breaks stale-cookie deadlock on Wave 1 public routes and keeps EN-only routes non-navigating", async () => {
    const assign = vi.fn()
    const origLocation = window.location
    const origLanguages = Object.getOwnPropertyDescriptor(window.navigator, "languages")
    const setLoc = (pathname: string, search = "", hash = "") => {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { pathname, search, hash, protocol: "https:", assign, reload: vi.fn() },
      })
    }

    try {
      // 1. Stale alook_locale=ja cookie on English /pricing -> active is en, clicking ja navigates to /ja/pricing.
      document.cookie = `${LOCALE_COOKIE_NAME}=ja; Path=/; SameSite=Lax`
      setLoc("/pricing", "?utm_source=test", "#faq")
      state.localeOverride = "en"
      const enView = render(
        <LandingLanguageToggle surface="marketing_nav" triggerTestId="stale-en-trigger" />,
      )
      await openMenu(screen.getByTestId("stale-en-trigger"))
      const enRadios = screen.getAllByRole("radio")
      const enIdx = ACTIVE_LOCALES.indexOf("en") + 1
      const jaIdx = ACTIVE_LOCALES.indexOf("ja") + 1
      expect(enRadios[enIdx]).toHaveAttribute("aria-checked", "true")
      fireEvent.click(enRadios[jaIdx]!)
      await act(async () => {})
      expect(assign).toHaveBeenCalledWith("/ja/pricing?utm_source=test#faq")
      enView.unmount()

      // 2. Auto on /zh-cn/pricing resolves navigator.languages=["ja-JP"] -> navigates to /ja/pricing.
      assign.mockClear()
      setLoc("/zh-cn/pricing", "?ref=1", "")
      state.localeOverride = "zh-CN"
      Object.defineProperty(window.navigator, "languages", {
        configurable: true,
        value: ["ja-JP", "en-US"],
      })
      const zhView = render(
        <LandingLanguageToggle surface="marketing_nav" triggerTestId="auto-zh-trigger" />,
      )
      await openMenu(screen.getByTestId("auto-zh-trigger"))
      fireEvent.click(screen.getAllByRole("radio")[0]!)
      await act(async () => {})
      expect(assign).toHaveBeenCalledWith("/ja/pricing?ref=1")
      zhView.unmount()

      // 3. EN-only /compare saves preference without navigating to a 404 localized URL.
      assign.mockClear()
      state.applyLocaleCalls.length = 0
      document.cookie = `${LOCALE_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`
      setLoc("/compare")
      state.localeOverride = "en"
      const cmpView = render(
        <LandingLanguageToggle surface="marketing_nav" triggerTestId="en-only-trigger" />,
      )
      await openMenu(screen.getByTestId("en-only-trigger"))
      fireEvent.click(screen.getAllByRole("radio")[jaIdx]!)
      await act(async () => {})
      expect(state.applyLocaleCalls).toEqual([{ pref: "ja", surface: "marketing_nav" }])
      expect(assign).not.toHaveBeenCalled()
      cmpView.unmount()
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: origLocation })
      if (origLanguages) {
        Object.defineProperty(window.navigator, "languages", origLanguages)
      }
    }
  })
})

describe("UserSettings header language switcher", () => {
  it("removes the standalone Language tab, keeps header switcher visible across tabs, and falls back from initialTab='language'", async () => {
    const owner = await createCommunityQueryOwner()
    const baseProps = {
      billingEnabled: true,
      onClose: vi.fn(),
      userId: "viewer-1",
      userName: "Alex Rivera",
      userEmail: "alex@example.com",
      aboutMe: "Designing calm collaboration tools.",
      avatar: "A",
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

    const tabTestIds = view.getAllByRole("tab").map((tab) => tab.getAttribute("data-testid"))
    expect(tabTestIds).not.toContain(tid.settingsTab("language"))
    expect(view.getByTestId(tid.settingsTab("profile"))).toHaveAttribute("aria-selected", "true")
    expect(view.getByRole("heading", { level: 1 })).toHaveTextContent("My Profile")
    expect(view.getByTestId(tid.settingsLanguageSelect)).toBeVisible()

    // Remains visible when switching to Appearance
    fireEvent.click(view.getByTestId(tid.settingsTab("appearance")))
    expect(view.getByTestId(tid.settingsTab("appearance"))).toHaveAttribute("aria-selected", "true")
    expect(view.getByTestId(tid.settingsLanguageSelect)).toBeVisible()

    // Hidden during account deletion flow
    fireEvent.click(view.getByTestId(tid.settingsTab("profile")))
    fireEvent.click(view.getByTestId(tid.accountDeletionOpen))
    expect(view.queryByTestId(tid.settingsLanguageSelect)).toBeNull()

    view.unmount()
  })

  it("focuses active radio on open and Escape closes only the language popover inside UserSettings Dialog", async () => {
    const owner = await createCommunityQueryOwner()
    const onDialogOpenChange = vi.fn()
    const onCloseSettings = vi.fn()

    const view = render(
      <CommunityTestProvider client={owner.client} registry={owner.registry}>
        <Dialog open modal="trap-focus" onOpenChange={onDialogOpenChange}>
          <DialogContent showCloseButton={false}>
            <DialogTitle className="sr-only">User Settings</DialogTitle>
            <UserSettings
              initialTab="profile"
              billingEnabled
              onClose={onCloseSettings}
              userId="viewer-1"
              userName="Alex Rivera"
              userEmail="alex@example.com"
              aboutMe="Designing calm collaboration tools."
              avatar="A"
              statusEmoji={null}
              statusText={null}
              onSave={vi.fn()}
              onAccountDeleted={vi.fn(async () => {})}
            />
          </DialogContent>
        </Dialog>
      </CommunityTestProvider>,
    )

    const trigger = view.getByTestId(tid.settingsLanguageSelect)
    trigger.focus()
    fireEvent.click(trigger)
    await screen.findByRole("radiogroup")
    await act(async () => {})

    const radios = screen.getAllByRole("radio")
    expect(radios[0]).toHaveFocus()

    fireEvent.keyDown(radios[0]!, { key: "ArrowDown" })
    expect(radios[1]).toHaveFocus()

    fireEvent.keyDown(radios[1]!, { key: "Escape" })
    await act(async () => {})

    expect(screen.queryByRole("radiogroup")).toBeNull()
    expect(onDialogOpenChange).not.toHaveBeenCalledWith(false)
    expect(onCloseSettings).not.toHaveBeenCalled()
    expect(trigger).toHaveFocus()

    view.unmount()
  })

  it("falls back to English endonym when active display locale is unsupported", () => {
    state.localeOverride = "fr"
    const view = render(
      <LanguageSwitcherButton triggerTestId={tid.settingsLanguageSelect} />,
    )
    expect(screen.getByTestId(tid.settingsLanguageSelect)).toHaveTextContent(LOCALE_ENDONYMS.en)
    view.unmount()
  })

  it("handles transient menu chunk load failures without crashing or poisoning retry", async () => {
    const rejections: unknown[] = []
    const onRejection = (event: PromiseRejectionEvent) => {
      rejections.push(event.reason)
    }
    window.addEventListener("unhandledrejection", onRejection)

    vi.resetModules()
    let shouldFail = true
    vi.doMock("./language-switcher-menu", async () => {
      if (shouldFail) throw new Error("Simulated chunk failure")
      return vi.importActual<typeof import("./language-switcher-menu")>("./language-switcher-menu")
    })

    try {
      const { LanguageSwitcherButton: FreshButton } = await import("./language-switcher")
      const view = render(<FreshButton triggerTestId="retry-lang-trigger" />)
      const trigger = screen.getByTestId("retry-lang-trigger")

      // Hover/focus preload swallows rejection with zero unhandledrejection
      fireEvent.pointerEnter(trigger)
      fireEvent.focus(trigger)
      await act(async () => {})
      expect(rejections).toEqual([])

      // Click during failure closes cleanly without crashing host
      fireEvent.click(trigger)
      await act(async () => {})
      expect(trigger).toHaveAttribute("aria-expanded", "false")
      expect(screen.queryByRole("radiogroup")).toBeNull()

      // Subsequent click after recovery loads and opens cleanly
      shouldFail = false
      fireEvent.click(trigger)
      await screen.findByRole("radiogroup")
      expect(trigger).toHaveAttribute("aria-expanded", "true")

      view.unmount()
    } finally {
      window.removeEventListener("unhandledrejection", onRejection)
      vi.doUnmock("./language-switcher-menu")
      vi.resetModules()
    }
  })
})
