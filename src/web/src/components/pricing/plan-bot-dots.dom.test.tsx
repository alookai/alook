import React from "react"
import { afterEach, describe, expect, it } from "vitest"
import { setLocale } from "#paraglide/runtime"
import { community_billing_cap_slot_bot_one } from "#paraglide/messages/community_billing_cap_slot_bot_one"
import { community_billing_cap_slot_bot_other } from "#paraglide/messages/community_billing_cap_slot_bot_other"
import { render } from "@/test/react-dom-harness"
import { PlanBotDots } from "./plan-bot-dots"

describe("PlanBotDots", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("renders singular and plural localized aria-labels and dot geometry", () => {
    setLocale("en", { reload: false })
    const singular = render(React.createElement(PlanBotDots, { count: 1 }))
    expect(singular.getByRole("img")).toHaveAttribute("aria-label", community_billing_cap_slot_bot_one())
    expect(singular.container.querySelectorAll("circle")).toHaveLength(1)
    singular.unmount()

    const multiRow = render(React.createElement(PlanBotDots, { count: 15, className: "dots" }))
    const svg = multiRow.getByRole("img")
    expect(svg).toHaveAttribute("aria-label", community_billing_cap_slot_bot_other({ limit: 15 }))
    expect(svg).toHaveClass("dots")
    expect(multiRow.container.querySelectorAll("circle")).toHaveLength(15)
    multiRow.unmount()

    setLocale("zh-CN", { reload: false })
    const zhSingular = render(React.createElement(PlanBotDots, { count: 1 }))
    expect(zhSingular.getByRole("img")).toHaveAttribute("aria-label", community_billing_cap_slot_bot_one())
    zhSingular.unmount()

    const zhPlural = render(React.createElement(PlanBotDots, { count: 10 }))
    expect(zhPlural.getByRole("img")).toHaveAttribute("aria-label", community_billing_cap_slot_bot_other({ limit: 10 }))
  })
})
