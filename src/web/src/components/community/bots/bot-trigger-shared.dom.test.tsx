import React from "react"
import { describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { ImPairingCodeWell } from "./bot-trigger-shared"
import { BotTriggersListPanel, type BotTriggerDisplayItem } from "./bot-triggers-list-panel"

vi.mock("@/hooks/community/use-community-view-source", () => ({
  useCommunityViewSource: () => ({
    signal: new AbortController().signal,
    tryCapture: () => () => {},
  }),
}))

describe("ImPairingCodeWell", () => {
  it("opens Telegram pairing link via Tauri opener in native clients", () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(window, "__TAURI__", {
      value: { opener: { openUrl } },
      configurable: true,
      writable: true,
    })
    try {
      const ui = render(
        <ImPairingCodeWell
          sourceKey="tg-pair"
          provider="telegram"
          code="123456"
          botUsername="@alook_helper_bot"
          refreshing={false}
          refreshError={null}
          onRefresh={vi.fn()}
          codeTestId="pair-code"
          refreshTestId="pair-refresh"
        />,
      )
      const link = ui.getByRole("link", { name: "Open @alook_helper_bot" }) as HTMLAnchorElement
      expect(link).toHaveAttribute("rel", "noopener noreferrer")
      const click = new MouseEvent("click", { bubbles: true, cancelable: true })
      link.dispatchEvent(click)
      expect(click.defaultPrevented).toBe(true)
      expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://t.me/alook_helper_bot?start=123456")
    } finally {
      delete (window as Window & { __TAURI__?: unknown }).__TAURI__
    }
  })
})

describe("BotTriggersListPanel mobile readability", () => {
  const sampleItem = (id: string, category: "im" | "email" | "webhook"): BotTriggerDisplayItem => ({
    id,
    name: `${category} trigger`,
    category,
    provider: category === "email" ? "gmail" : category === "im" ? "telegram" : "github",
    transport: "cloud_webhook",
    enabled: true,
    connectionStatus: "connected",
    allowedSenders: [],
    requireMentionInGroups: true,
    lastTriggeredAt: null,
    machineName: "Studio Mac",
  })

  it("fits category tabs cleanly on mobile and stacks description above CTA", () => {
    const ui = render(
      <BotTriggersListPanel
        botName="Maia"
        activeTab="email"
        imTriggers={[sampleItem("t1", "im")]}
        emailTriggers={[sampleItem("t2", "email")]}
        webhookTriggers={[sampleItem("t3", "webhook")]}
      />,
    )
    const tablist = ui.getByRole("tablist", { name: "Trigger categories" })
    expect(tablist.parentElement?.className).toContain("scroll-fade-x")
    expect(tablist.parentElement?.className).toContain("-my-2")
    expect(tablist.parentElement?.className).toContain("py-2")
    expect(tablist.className).toContain("min-w-full")
    expect(tablist.className).toContain("w-max")
    for (const tab of ui.getAllByRole("tab")) {
      expect(tab.className).toContain("max-sm:flex-auto")
      expect(tab.className).toContain("max-sm:text-xs")
    }
    const cta = ui.getByRole("button", { name: "Connect email" })
    expect(cta.parentElement?.className).toContain("flex-col")
    expect(cta.parentElement?.className).toContain("sm:flex-row")
  })
})
