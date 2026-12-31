import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { render, screen, setupUser } from "@/test/react-dom-harness"
import { MessageHeader, MessageHeaderMobileBack } from "./message-header"

describe("MessageHeader", () => {
  it("owns one stable left / identity / actions frame", () => {
    render(createElement(MessageHeader, {
      leading: createElement("span", { "data-zone": "leading" }),
      identity: createElement("span", null, "Identity"),
      actions: createElement("button", null, "Action"),
    }))

    const header = screen.getByRole("banner")
    expect(header).toHaveClass("h-12")
    expect(header.querySelector('[data-zone="leading"]')).not.toBeNull()
    expect(header.querySelector('[data-slot="message-header-identity"]')).toHaveTextContent("Identity")
    expect(header.querySelector('[data-slot="message-header-actions"]')).toHaveClass("gap-0.5")
    expect(header.querySelector('[data-slot="message-header-actions"]')).toContainElement(
      screen.getByRole("button", { name: "Action" }),
    )
  })

  it("keeps explicit parent navigation mobile-only with a 44px target", async () => {
    const onNavigate = vi.fn()
    const user = setupUser()
    render(createElement(MessageHeaderMobileBack, { onNavigate }))

    const back = screen.getByRole("button", { name: "Back" })
    expect(back).toHaveClass("-ml-3", "size-11", "sm:ml-0", "sm:size-7", "sm:hidden")
    await user.click(back)
    expect(onNavigate).toHaveBeenCalledOnce()
  })

  it("keeps the server Back disabled until the same control is hydrated", async () => {
    const onNavigate = vi.fn()
    const element = createElement(MessageHeaderMobileBack, { onNavigate })
    const container = document.createElement("div")
    container.innerHTML = renderToString(element)
    document.body.appendChild(container)
    const back = container.querySelector("button")!
    expect(back).toBeDisabled()
    expect(back).toHaveAttribute("aria-label", "Back")

    const user = setupUser()
    await user.click(back)
    expect(onNavigate).not.toHaveBeenCalled()

    render(element, { container, hydrate: true })
    expect(screen.getByRole("button", { name: "Back" })).toBe(back)
    expect(back).toBeEnabled()
    await user.click(back)
    expect(onNavigate).toHaveBeenCalledOnce()
  })

  it("tightens visible always-shown Back controls to 28px on desktop while preserving 44px on mobile", () => {
    render(createElement(MessageHeaderMobileBack, {
      onNavigate: () => undefined,
      display: "always",
    }))

    const button = screen.getByRole("button", { name: "Back" })
    expect(button).toHaveClass("-ml-3", "size-11", "sm:ml-0", "sm:size-7")
    expect(button).not.toHaveClass("sm:hidden")
  })

  it("keeps true 44px mobile geometry inside an embedded desktop phone preview", () => {
    render(createElement(MessageHeaderMobileBack, {
      onNavigate: () => undefined,
      display: "mobile-preview",
    }))

    const button = screen.getByRole("button", { name: "Back" })
    expect(button).toHaveClass("-ml-3", "size-11")
    expect(button).not.toHaveClass("sm:size-7")
    expect(button).not.toHaveClass("sm:ml-0")
    expect(button).not.toHaveClass("sm:hidden")
  })
})
