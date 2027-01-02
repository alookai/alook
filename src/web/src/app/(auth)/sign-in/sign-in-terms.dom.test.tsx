import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setLocale } from "#paraglide/runtime"
import { render, screen, setupUser } from "@/test/react-dom-harness"

const externalLink = vi.hoisted(() => ({
  click: vi.fn(),
}))

vi.mock("@/lib/external-link", () => ({
  handleMessageExternalLinkClick: externalLink.click,
}))

import { SignInTermsNotice } from "./sign-in-terms"

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("sign-in passive terms notice", () => {
  it("renders passive consent-on-continue copy without any checkbox or confirmation dialog", () => {
    render(createElement(SignInTermsNotice))

    expect(screen.queryByRole("checkbox")).toBeNull()
    expect(screen.queryByRole("dialog")).toBeNull()
    const notice = screen.getByTestId("sign-in-terms")
    expect(notice).toHaveTextContent(
      "By continuing, you agree to our Terms of Service and Privacy Policy.",
    )
  })

  it("wires Terms of Service and Privacy Policy through the external link handler", async () => {
    const user = setupUser()
    render(createElement(SignInTermsNotice))

    for (const [name, path] of [
      ["Terms of Service", "/terms"],
      ["Privacy Policy", "/privacy"],
    ] as const) {
      const link = screen.getByRole("link", { name })
      expect(link).toHaveAttribute("href", path)
      expect(link).toHaveAttribute("target", "_blank")
      expect(link).toHaveAttribute("rel", "noopener noreferrer")
      link.addEventListener("click", (event) => event.preventDefault())
      await user.click(link)
      expect(externalLink.click).toHaveBeenLastCalledWith(
        expect.any(Object),
        expect.stringContaining(path),
      )
    }
    expect(externalLink.click).toHaveBeenCalledTimes(2)
  })

  it("renders locale-appropriate terminal punctuation across all 5 locales without ASCII periods in CJK", () => {
    for (const [locale, expectedEnd] of [
      ["en", "."],
      ["ko", "."],
      ["zh-CN", "\u3002"],
      ["zh-TW", "\u3002"],
      ["ja", "\u3002"],
    ] as const) {
      setLocale(locale, { reload: false })
      const view = render(createElement(SignInTermsNotice))
      const text = screen.getByTestId("sign-in-terms").textContent ?? ""
      expect(text.endsWith(expectedEnd), `${locale}: ${text}`).toBe(true)
      if (expectedEnd === "\u3002") {
        expect(text.endsWith("."), `${locale} trailing ASCII period: ${text}`).toBe(false)
      }
      view.unmount()
    }
  })
})
