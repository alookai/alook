import { createElement } from "react"
import { describe, expect, it } from "vitest"
import { render } from "@/test/react-dom-harness"
import { PresenceStatus } from "./presence-status"

describe("PresenceStatus", () => {
  it("tags the indicator dot with data-slot=presence-status-dot across online, offline, and unknown states", () => {
    const view = render(createElement(PresenceStatus, { online: true, label: "Online" }))
    const root = view.container.querySelector('[data-slot="presence-status"]')!
    const dot = root.querySelector('[data-slot="presence-status-dot"]')!
    expect(root).toHaveAttribute("data-online", "true")
    expect(root).toHaveAttribute("data-presence", "online")
    expect(dot).toHaveClass("bg-status-online")

    view.rerender(createElement(PresenceStatus, { online: false, label: "Offline" }))
    expect(root).not.toHaveAttribute("data-online")
    expect(root).toHaveAttribute("data-presence", "offline")
    expect(root.querySelector('[data-slot="presence-status-dot"]')).toHaveClass("bg-status-offline")

    view.rerender(createElement(PresenceStatus, { online: false, known: false, label: "Checking…" }))
    expect(root).toHaveAttribute("data-presence", "unknown")
    expect(root.querySelector('[data-slot="presence-status-dot"]')).toHaveClass("bg-muted-foreground")
  })
})
