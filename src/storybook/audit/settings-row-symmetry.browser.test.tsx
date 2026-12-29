import "../preview/styles.css"
import "../../web/src/components/brand/technostalgia-community.css"

import type { ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"

import { AppearanceSettings } from "@/components/community/settings/appearance-settings"
import { AutomationCodeForm } from "@/components/community/settings/automation-settings"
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
        const triggers = Array.from(row.querySelectorAll<HTMLElement>('[data-slot="tabs-trigger"]'))
        const rowStyle = getComputedStyle(row)
        expect(rowStyle.borderTopWidth).toBe("0px")
        expect(rowStyle.borderBottomWidth).toBe("0px")
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1)
        for (const trigger of triggers) {
          expect(trigger.scrollWidth).toBeLessThanOrEqual(trigger.clientWidth + 1)
        }
        const tStyle = getComputedStyle(triggers[0]!)
        const labelRect = label.getBoundingClientRect()
        const tabsRect = tabsList.getBoundingClientRect()
        return {
          direction: rowStyle.flexDirection,
          stacked: tabsRect.top >= labelRect.bottom - 1,
          tabsLeft: tabsRect.left,
          tabsRight: tabsRect.right,
          typography: [tStyle.fontSize, tStyle.fontWeight, tStyle.paddingLeft, tStyle.paddingRight],
        }
      })

      expect(metrics[0]!.direction).toBe(expectedDirection)
      expect(metrics[1]!.direction).toBe(expectedDirection)
      expect(metrics[0]!.stacked).toBe(expectedDirection === "column")
      expect(metrics[1]!.stacked).toBe(expectedDirection === "column")
      expect(metrics[0]!.typography).toEqual(metrics[1]!.typography)
      const edgeDelta = expectedDirection === "column"
        ? Math.abs(metrics[0]!.tabsLeft - metrics[1]!.tabsLeft)
        : Math.abs(metrics[0]!.tabsRight - metrics[1]!.tabsRight)
      expect(edgeDelta).toBeLessThanOrEqual(1)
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
      const sdkSwitches = Array.from(host.querySelectorAll<HTMLLabelElement>("label"))
        .filter((label) => label.textContent?.includes("Full app access"))
        .map((label) => label.querySelector<HTMLElement>('[role="switch"]')!)
      expect(sdkSwitches).toHaveLength(2)
      flushSync(() => {
        for (const sw of sdkSwitches) sw.click()
      })
      const advancedBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
        .find((btn) => btn.textContent?.trim() === "Advanced")!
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
})
