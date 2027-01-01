import "../preview/styles.css"
import "../../web/src/components/brand/technostalgia-community.css"

import type { ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"

import { BusinessFixtures } from "../preview/business-fixtures"
import { SAMPLE_DB_PARTNER_PACK } from "../stories/business/server-themes-fixtures"
import { BotPiiList } from "@/components/community/bots/bot-pii-list"
import { AppearanceSettings } from "@/components/community/settings/appearance-settings"
import { LanguageSwitcherButton } from "@/components/i18n/language-switcher"
import { AutomationCodeForm } from "@/components/community/settings/automation-settings"
import { ServerSettingsAdminTheme } from "@/components/community/settings/server-settings-theme"
import { InboxPopover } from "@/components/community/shell/inbox/community-inbox-popover"
import { QuickSwitcherPalette } from "@/components/community/shell/quick-switcher-dialog-content"
import { tid } from "@/lib/community/testids"
import {
  clearDynamicPartnerThemeRuntime,
  registerPartnerThemePacks,
} from "@/lib/theme/pack-registry-runtime"
import { TEXT_SCALE_ATTR } from "@/lib/theme/text-scale"

let activeRoot: Root | null = null
let activeHost: HTMLDivElement | null = null

function unmountActive() {
  if (activeRoot) {
    flushSync(() => {
      activeRoot?.unmount()
    })
    activeRoot = null
  }
  activeHost?.remove()
  activeHost = null
}

async function mountAtWidth(node: ReactNode, widthPx: number): Promise<HTMLDivElement> {
  unmountActive()
  document.body.className = "alook-tn"
  document.body.style.margin = "0"
  const host = document.createElement("div")
  host.style.width = `${widthPx}px`
  document.body.appendChild(host)
  const root = createRoot(host)
  flushSync(() => {
    root.render(node)
  })
  activeHost = host
  activeRoot = root
  await document.fonts.ready
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  return host
}

afterEach(() => {
  unmountActive()
  clearDynamicPartnerThemeRuntime()
  document.body.className = ""
  document.documentElement.removeAttribute(TEXT_SCALE_ATTR)
})

describe("Settings card All-or-Nothing Wrapping geometry (real Chromium)", () => {
  it.each([
    { widthPx: 358, expectedDirection: "column" as const, scale: "default" as const },
    { widthPx: 414, expectedDirection: "column" as const, scale: "default" as const },
    { widthPx: 576, expectedDirection: "row" as const, scale: "default" as const },
    { widthPx: 350, expectedDirection: "column" as const, scale: "xlarge" as const },
    { widthPx: 640, expectedDirection: "row" as const, scale: "xlarge" as const },
  ])(
    "keeps Appearance Text size and Style synchronized with identical trigger typography (width=$widthPx, scale=$scale)",
    async ({ widthPx, expectedDirection, scale }) => {
      if (scale === "xlarge") document.documentElement.setAttribute(TEXT_SCALE_ATTR, "xlarge")
      const host = await mountAtWidth(<AppearanceSettings />, widthPx)
      const card = host.querySelector<HTMLElement>('[data-slot="appearance-settings-group"]')!
      expect(card.querySelectorAll('[data-slot="separator"], hr')).toHaveLength(0)
      expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1)

      const rows = Array.from(card.children) as HTMLElement[]
      expect(rows).toHaveLength(2)

      const metrics = rows.map((row) => {
        const label = row.querySelector<HTMLElement>('[data-slot="label"]')!
        const tabsList = row.querySelector<HTMLElement>('[data-slot="tabs-list"]')!
        const controlBox = tabsList.closest<HTMLElement>('[data-slot="tabs-list-scroll"]') ?? tabsList
        const triggers = Array.from(row.querySelectorAll<HTMLElement>('[data-slot="tabs-trigger"]'))
        const rowStyle = getComputedStyle(row)
        expect(rowStyle.borderTopWidth).toBe("0px")
        expect(rowStyle.borderBottomWidth).toBe("0px")
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1)
        expect(tabsList.scrollWidth).toBeLessThanOrEqual(tabsList.clientWidth + 1)
        for (const trigger of triggers) {
          expect(trigger.scrollWidth).toBeLessThanOrEqual(trigger.clientWidth + 1)
        }
        const tStyle = getComputedStyle(triggers[0]!)
        const labelRect = label.getBoundingClientRect()
        const controlRect = controlBox.getBoundingClientRect()
        return {
          direction: rowStyle.flexDirection,
          stacked: controlRect.top >= labelRect.bottom - 1,
          controlLeft: controlRect.left,
          controlRight: controlRect.right,
          typography: [tStyle.fontSize, tStyle.fontWeight, tStyle.paddingLeft, tStyle.paddingRight],
        }
      })

      for (const m of metrics) {
        expect(m.direction).toBe(expectedDirection)
        expect(m.stacked).toBe(expectedDirection === "column")
      }
      expect(metrics[1]!.typography).toEqual(metrics[0]!.typography)
      const edgeDelta = expectedDirection === "column"
        ? Math.abs(metrics[0]!.controlLeft - metrics[1]!.controlLeft)
        : Math.abs(metrics[0]!.controlRight - metrics[1]!.controlRight)
      expect(edgeDelta).toBeLessThanOrEqual(1)
    },
  )

  it.each([
    { widthPx: 358, scale: "default" as const },
    { widthPx: 414, scale: "default" as const },
    { widthPx: 576, scale: "default" as const },
    { widthPx: 350, scale: "xlarge" as const },
    { widthPx: 640, scale: "xlarge" as const },
  ])(
    "keeps Language switcher button and popover aligned with zero dividers or overflow (width=$widthPx, scale=$scale)",
    async ({ widthPx, scale }) => {
      if (scale === "xlarge") document.documentElement.setAttribute(TEXT_SCALE_ATTR, "xlarge")
      const host = await mountAtWidth(
        <div className="flex items-center justify-end p-2">
          <LanguageSwitcherButton />
        </div>,
        widthPx,
      )
      const trigger = host.querySelector<HTMLButtonElement>("[data-alook-language-trigger]")!
      expect(trigger).not.toBeNull()
      expect(trigger.scrollWidth).toBeLessThanOrEqual(trigger.clientWidth + 1)

      flushSync(() => {
        trigger.click()
      })
      let popover: HTMLElement | null = null
      for (let i = 0; i < 40 && !popover; i += 1) {
        await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))
        popover = document.querySelector<HTMLElement>("[data-alook-language-popover]")
      }
      expect(popover).not.toBeNull()
      popover = popover!
      expect(popover.querySelectorAll('hr, [data-slot="separator"]')).toHaveLength(0)
      expect(popover.scrollWidth).toBeLessThanOrEqual(popover.clientWidth + 1)

      const options = Array.from(popover.querySelectorAll<HTMLElement>('[data-slot="language-option"]'))
      expect(options).toHaveLength(6)
      const lefts: number[] = []
      for (const option of options) {
        const cs = getComputedStyle(option)
        expect(cs.borderTopWidth).toBe("0px")
        expect(cs.borderBottomWidth).toBe("0px")
        const primary = option.querySelectorAll<HTMLElement>("span")[1]!
        lefts.push(primary.getBoundingClientRect().left)
        for (const span of option.querySelectorAll<HTMLElement>("span")) {
          expect(span.scrollHeight).toBeLessThanOrEqual(span.clientHeight + 1.5)
        }
      }
      expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThanOrEqual(0.5)
    },
  )

  it.each([
    { widthPx: 358, expectedDirection: "column" as const },
    { widthPx: 414, expectedDirection: "column" as const },
    { widthPx: 576, expectedDirection: "row" as const },
  ])(
    "keeps Automation Request limits editable and fixed rows synchronized (width=$widthPx)",
    async ({ widthPx, expectedDirection }) => {
      const host = await mountAtWidth(
        <AutomationCodeForm pending={false} onCancel={() => {}} onSave={async () => {}} />,
        widthPx,
      )
      const sdkSwitches = Array.from(
        host.querySelectorAll<HTMLElement>(
          '[role="switch"][aria-describedby^="automation-perm-desc-sdk."]',
        ),
      )
      expect(sdkSwitches).toHaveLength(2)
      flushSync(() => {
        for (const sw of sdkSwitches) sw.click()
      })
      const advancedBtn = host.querySelector<HTMLButtonElement>(
        'button[aria-controls="automation-rate-limits"]',
      )!
      flushSync(() => {
        advancedBtn.click()
      })
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))

      const rows = Array.from(host.querySelectorAll<HTMLElement>("#automation-rate-limits > div"))
      expect(rows.length).toBeGreaterThanOrEqual(5)
      for (const row of rows) {
        expect(getComputedStyle(row).flexDirection).toBe(expectedDirection)
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1)
      }
    },
  )

  it("keeps Inbox dock tabs and Mark-all-read collision-free at 390px + 125% text scale", async () => {
    document.documentElement.setAttribute(TEXT_SCALE_ATTR, "xlarge")
    const host = await mountAtWidth(
      <InboxPopover
        unreads={[]}
        unreadDms={[
          {
            channelId: "dm-1",
            otherUserId: "u-1",
            otherUserName: "Alli",
            otherUserDiscriminator: "6011",
            otherUserAvatar: "A",
            otherUserAvatarVersion: 0,
            lastMessageAt: "2026-12-30T00:00:00.000Z",
            unreadCount: 14,
            lastUnreadSeq: 14,
          },
        ]}
        mentions={[]}
        marked={[]}
        hasProjectedUnreads
        hasProjectedMentions={false}
        onMarkAllRead={() => {}}
      />,
      390,
    )
    const header = host.querySelector<HTMLElement>('[data-slot="inbox-header"]')!
    const title = host.querySelector<HTMLElement>('[data-slot="inbox-header-title"]')!
    const tabList = host.querySelector<HTMLElement>(`[data-testid="${tid.inboxTabList}"]`)!
    const tabs = Array.from(tabList.querySelectorAll<HTMLElement>('[role="tab"]'))
    expect(tabs.length).toBeGreaterThanOrEqual(2)
    const markedTab = tabs.at(-1)!
    const markAllBtn = header.querySelector<HTMLElement>(":scope > button")!

    const titleRect = title.getBoundingClientRect()
    expect(titleRect.width).toBeLessThanOrEqual(1)
    expect(titleRect.height).toBeLessThanOrEqual(1)
    expect(getComputedStyle(tabList).maxWidth).toBe("none")
    expect(markedTab.getBoundingClientRect().right).toBeLessThanOrEqual(markAllBtn.getBoundingClientRect().left + 1)
    expect(tabList.scrollWidth).toBeLessThanOrEqual(tabList.clientWidth + 1)
    expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth + 1)

    // Under narrow overflow (220px + 125%), the scrollable track must still enclose Marked unclipped
    const narrowHost = await mountAtWidth(
      <InboxPopover
        unreads={[]}
        unreadDms={[
          {
            channelId: "dm-1",
            otherUserId: "u-1",
            otherUserName: "Alli",
            otherUserDiscriminator: "6011",
            otherUserAvatar: "A",
            otherUserAvatarVersion: 0,
            lastMessageAt: "2026-12-30T00:00:00.000Z",
            unreadCount: 14,
            lastUnreadSeq: 14,
          },
        ]}
        mentions={[]}
        marked={[]}
        hasProjectedUnreads
        hasProjectedMentions={false}
        onMarkAllRead={() => {}}
      />,
      220,
    )
    const narrowTabList = narrowHost.querySelector<HTMLElement>(`[data-testid="${tid.inboxTabList}"]`)!
    const narrowScroll = narrowTabList.closest<HTMLElement>('[data-slot="tabs-list-scroll"]')!
    const narrowTabs = Array.from(narrowTabList.querySelectorAll<HTMLElement>('[role="tab"]'))
    expect(narrowTabs.length).toBeGreaterThanOrEqual(2)
    const narrowMarked = narrowTabs.at(-1)!
    expect(getComputedStyle(narrowTabList).maxWidth).toBe("none")
    expect(narrowScroll.scrollWidth).toBeGreaterThan(narrowScroll.clientWidth)
    expect(narrowTabList.getBoundingClientRect().right).toBeGreaterThanOrEqual(
      narrowMarked.getBoundingClientRect().right - 0.5,
    )
  })

  it("unclips Terracotta at 390px + 125% and clears divider borders on Settings, PII, and QuickSwitcher", async () => {
    document.documentElement.setAttribute(TEXT_SCALE_ATTR, "xlarge")
    registerPartnerThemePacks([SAMPLE_DB_PARTNER_PACK])
    const themeHost = await mountAtWidth(
      <BusinessFixtures>
        <ServerSettingsAdminTheme serverName="Acme" serverTheme={null} onUpdateTheme={() => {}} />
      </BusinessFixtures>,
      358,
    )
    const partnerToggle = themeHost.querySelector<HTMLElement>(`[data-testid="${tid.serverThemePartnerToggle}"]`)!
    expect(getComputedStyle(partnerToggle.parentElement!).borderTopWidth).toBe("0px")
    const terracottaCard = Array.from(themeHost.querySelectorAll<HTMLElement>('[role="radio"]'))
      .find((card) => card.textContent?.includes("Terracotta"))!
    for (const label of terracottaCard.querySelectorAll<HTMLElement>("span")) {
      expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 1)
    }

    const piiHost = await mountAtWidth(
      <BotPiiList
        botName="Alli"
        plugins={[
          { id: "secrets", name: "Secrets", description: "Blocks access tokens", enabled: true },
          { id: "email", name: "Email addresses", description: "Blocks email addresses", enabled: false },
        ]}
        pending={false}
        onSetEnabled={() => {}}
        onDelete={async () => true}
      />,
      358,
    )
    const piiItems = Array.from(piiHost.querySelectorAll<HTMLElement>("li"))
    expect(piiItems).toHaveLength(2)
    expect(getComputedStyle(piiItems[1]!).borderTopWidth).toBe("0px")

    await mountAtWidth(
      <QuickSwitcherPalette
        open
        items={[{ id: "c1", kind: "channel", label: "#general", subtitle: "Acme", href: "/c/channels/s1/c1" }]}
        onSelect={() => {}}
        onClose={() => {}}
      />,
      390,
    )
    const dialog = document.querySelector<HTMLElement>('[data-slot="quick-switcher-dialog"]')!
    const footer = dialog.lastElementChild as HTMLElement
    expect(getComputedStyle(footer).borderTopWidth).toBe("0px")
  })
})
