import React from "react"
import { describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { ImPairingCodeWell } from "./bot-trigger-shared"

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
