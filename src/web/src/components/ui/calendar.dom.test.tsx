import { afterEach, describe, expect, it } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { render } from "@/test/react-dom-harness"
import { Calendar } from "./calendar"

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("Calendar localized today label", () => {
  it("formats today's day button label dynamically across locales", () => {
    const today = new Date()
    const enView = render(<Calendar mode="single" defaultMonth={today} />)
    const enTodayBtn = enView.container.querySelector('[data-today="true"] button')
    expect(enTodayBtn?.getAttribute("aria-label")).toContain("Today")
    enView.unmount()

    setLocale("zh-CN", { reload: false })
    const zhView = render(<Calendar mode="single" defaultMonth={today} />)
    const zhTodayBtn = zhView.container.querySelector('[data-today="true"] button')
    const expectedPrefix = m.errors_calendar_today_date({ date: "" }).trim()
    expect(zhTodayBtn?.getAttribute("aria-label")).toContain(expectedPrefix)
    zhView.unmount()
  })
})
