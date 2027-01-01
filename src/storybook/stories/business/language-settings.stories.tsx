import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, userEvent, waitFor } from "storybook/test"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { UserSettings } from "../../../web/src/components/community/settings/user-settings"
import { MarketingNav } from "../../../web/src/components/home/marketing-nav"

function setStoryLocale(locale: "en" | "zh-CN") {
  const target = globalThis as { __ALOOK_LOCALE__?: string }
  const previous = target.__ALOOK_LOCALE__
  target.__ALOOK_LOCALE__ = locale
  return () => {
    if (previous === undefined) {
      delete target.__ALOOK_LOCALE__
    } else {
      target.__ALOOK_LOCALE__ = previous
    }
  }
}

function LanguageSettingsPreview() {
  return (
    <Fixtures>
      <div className="flex h-screen w-screen items-center justify-center bg-muted/40 p-0 sm:p-6">
        <div
          data-alook="settings-dialog"
          className={
            "flex h-full w-full flex-col overflow-hidden rounded-none bg-background "
            + "sm:h-170 sm:max-w-4xl sm:rounded-xl sm:border sm:border-border sm:shadow-2xl"
          }
        >
          <UserSettings
            initialTab="profile"
            billingEnabled
            computerUseEnabled={false}
            webNotificationsEnabled
            webVersion="27.1.101"
            onClose={() => {}}
            userId="user-demo-1"
            userName="Alex Rivera"
            userEmail="alex@example.com"
            aboutMe="Designing collaborative tools."
            avatar="Alex"
            statusEmoji={null}
            statusText={null}
            onSave={() => {}}
            onAccountDeleted={async () => {}}
          />
        </div>
      </div>
    </Fixtures>
  )
}

function LandingLanguageNavPreview() {
  return (
    <div className="landing min-h-screen w-full">
      <MarketingNav isLoggedIn={false} sticky collapseLinksOnMobile />
      <main className="mx-auto max-w-5xl px-6 py-12">
        <h1 className="text-2xl font-extrabold tracking-tight" style={{ color: "var(--landing-text)" }}>
          Multi-Agent Collaboration for Team and Friends
        </h1>
      </main>
    </div>
  )
}

async function assertLanguagePopoverContract(canvasElement: HTMLElement, expectMobile: boolean) {
  await document.fonts.ready
  if (expectMobile) {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
  }

  const trigger = await waitFor(() => {
    const el = canvasElement.querySelector<HTMLButtonElement>("[data-alook-language-trigger]")
    if (!el) throw new Error("Missing language switcher trigger")
    return el
  })
  const triggerRect = trigger.getBoundingClientRect()
  if (expectMobile) {
    const afterStyle = getComputedStyle(trigger, "::after")
    const topInset = afterStyle.content !== "none" ? (parseFloat(afterStyle.top) || 0) : 0
    const bottomInset = afterStyle.content !== "none" ? (parseFloat(afterStyle.bottom) || 0) : 0
    await expect(triggerRect.height - topInset - bottomInset).toBeGreaterThanOrEqual(44)
  }

  await userEvent.click(trigger)
  const popover = await waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-alook-language-popover]")
    if (!el) throw new Error("Missing language popover")
    return el
  })
  await waitFor(async () => {
    const running = popover
      .getAnimations({ subtree: true })
      .some((anim) => anim.playState === "running")
    await expect(running).toBe(false)
  })

  await expect(popover.querySelectorAll('hr, [data-slot="separator"]')).toHaveLength(0)
  await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth + 1,
  )

  const options = Array.from(popover.querySelectorAll<HTMLElement>('[data-slot="language-option"]'))
  await expect(options).toHaveLength(6)
  const lefts: number[] = []
  for (const option of options) {
    const style = getComputedStyle(option)
    await expect(style.borderTopWidth).toBe("0px")
    await expect(style.borderBottomWidth).toBe("0px")
    if (expectMobile) {
      await expect(option.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    }
    const primary = option.querySelectorAll<HTMLElement>("span")[1]
    await expect(primary).not.toBeUndefined()
    lefts.push(primary!.getBoundingClientRect().left)
  }
  await expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThanOrEqual(0.5)
}

const meta: Meta<typeof LanguageSettingsPreview> = {
  title: "Web/Business/Language Settings",
  component: LanguageSettingsPreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
  },
}

export default meta
type Story = StoryObj<typeof LanguageSettingsPreview>

export const EnglishLight: Story = {
  globals: { theme: "light" },
  beforeEach: () => setStoryLocale("en"),
  play: async ({ canvasElement }) => {
    await assertLanguagePopoverContract(canvasElement, false)
  },
}

export const EnglishDark: Story = {
  globals: { theme: "dark" },
  beforeEach: () => setStoryLocale("en"),
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    await assertLanguagePopoverContract(canvasElement, false)
  },
}

export const SimplifiedChineseLight: Story = {
  globals: { theme: "light" },
  beforeEach: () => setStoryLocale("zh-CN"),
}

export const SimplifiedChineseDark: Story = {
  globals: { theme: "dark" },
  beforeEach: () => setStoryLocale("zh-CN"),
}

export const MobileEnglishDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile1" } },
  beforeEach: () => setStoryLocale("en"),
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    await assertLanguagePopoverContract(canvasElement, true)
  },
}

export const LandingNavLight: Story = {
  globals: { theme: "light" },
  beforeEach: () => setStoryLocale("en"),
  render: () => <LandingLanguageNavPreview />,
  play: async ({ canvasElement }) => {
    await assertLanguagePopoverContract(canvasElement, false)
  },
}

export const LandingNavMobileDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile1" } },
  beforeEach: () => setStoryLocale("en"),
  render: () => <LandingLanguageNavPreview />,
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    const trigger = await waitFor(() => {
      const el = canvasElement.querySelector<HTMLButtonElement>("[data-alook-language-trigger]")
      if (!el) throw new Error("Missing landing language trigger")
      return el
    })
    await userEvent.click(trigger)
    const popover = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-alook-language-popover]")
      if (!el) throw new Error("Missing landing language popover")
      return el
    })
    await expect(popover.querySelectorAll('hr, [data-slot="separator"]')).toHaveLength(0)
    await expect(popover.querySelectorAll('[data-slot="language-option"]')).toHaveLength(6)
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth + 1,
    )
  },
}
