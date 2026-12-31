import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render } from "@/test/react-dom-harness"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { resetEmptyStateTelemetryForTests } from "@/hooks/community/use-empty-state-telemetry"
import { ScheduleBotNotice } from "./schedule-bot-notice"
import { ScheduleEmptyCatalog } from "./schedule-empty-catalog"
import type { ScheduleActor } from "./schedule-types"

const botA: ScheduleActor = { id: "bot-a", name: "Alli", kind: "bot" }
const botB: ScheduleActor = { id: "bot-b", name: "Ben", kind: "bot" }

describe("ScheduleEmptyCatalog empty-state telemetry", () => {
  let trackSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resetEmptyStateTelemetryForTests()
    trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
  })

  afterEach(() => {
    cleanup()
    trackSpy.mockRestore()
  })

  it("tracks range_jump, clear_bot_filter, and ask_bot actions", () => {
    const onJumpToSchedule = vi.fn()
    const onClearBotFilter = vi.fn()
    const onAskBot = vi.fn()
    const targetDate = new Date("2026-12-31T09:00:00Z")
    const jumpTarget = {
      kind: "next" as const,
      iso: targetDate.toISOString(),
      targetDate,
      event: { title: "Daily sync", creator: botA },
    }

    const view = render(
      <ScheduleEmptyCatalog
        bots={[botA, botB]}
        selectedBot={botA}
        outsideRangeJump={jumpTarget as never}
        onJumpToSchedule={onJumpToSchedule}
        onClearBotFilter={onClearBotFilter}
        onAskBot={onAskBot}
      />,
    )
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.shown",
      surface: "schedule_catalog",
      target: "range_jump",
    })
    fireEvent.click(view.getByRole("button", { name: "Jump" }))
    fireEvent.click(view.getByRole("button", { name: "Show all bots" }))
    fireEvent.click(view.getByRole("button", { name: /Ask Alli to schedule/i }))
    expect(onJumpToSchedule).toHaveBeenCalledWith(targetDate)
    expect(onClearBotFilter).toHaveBeenCalledOnce()
    expect(onAskBot).toHaveBeenCalledWith("bot-a")
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "schedule_catalog",
      target: "range_jump.jump",
    })
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "schedule_catalog",
      target: "range_jump.clear_bot_filter",
    })
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "schedule_catalog",
      target: "range_jump.ask_bot",
    })

    // Multi-bot picker inside range_jump
    view.rerender(
      <ScheduleEmptyCatalog
        bots={[botA, botB]}
        selectedBot={null}
        outsideRangeJump={jumpTarget as never}
        onJumpToSchedule={onJumpToSchedule}
        onAskBot={onAskBot}
      />,
    )
    fireEvent.click(view.getByRole("button", { name: /Ask a bot to schedule something new/i }))
    fireEvent.click(view.getByRole("button", { name: "Ben" }))
    expect(onAskBot).toHaveBeenCalledWith("bot-b")
  })

  it("tracks no_bots, bot_filtered, and starter_catalog variants and CTA clicks", () => {
    const onOpenBots = vi.fn()
    const onAskBot = vi.fn()
    const onClearBotFilter = vi.fn()

    const noBots = render(
      <ScheduleEmptyCatalog bots={[]} selectedBot={null} onOpenBots={onOpenBots} />,
    )
    fireEvent.click(noBots.getByRole("button", { name: "Create a bot" }))
    expect(onOpenBots).toHaveBeenCalledOnce()
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "schedule_catalog",
      target: "no_bots.create_bot",
    })
    noBots.unmount()

    const filtered = render(
      <ScheduleEmptyCatalog
        bots={[botA, botB]}
        selectedBot={botA}
        onAskBot={onAskBot}
        onClearBotFilter={onClearBotFilter}
      />,
    )
    fireEvent.click(filtered.getByRole("button", { name: "Ask Alli" }))
    fireEvent.click(filtered.getByRole("button", { name: "Show all bots" }))
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "schedule_catalog",
      target: "bot_filtered.ask_bot",
    })
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "schedule_catalog",
      target: "bot_filtered.clear_bot_filter",
    })
    filtered.unmount()

    // Single bot starter template direct click
    const single = render(
      <ScheduleEmptyCatalog bots={[botA]} selectedBot={null} onAskBot={onAskBot} />,
    )
    fireEvent.click(single.getByRole("button", { name: /Daily summary/i }))
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "interaction",
      name: "empty_state.cta_click",
      surface: "schedule_catalog",
      target: "starter_catalog.pick_template",
    })
    single.unmount()

    // Multi-bot starter template expanded picker click
    const multi = render(
      <ScheduleEmptyCatalog bots={[botA, botB]} selectedBot={null} onAskBot={onAskBot} />,
    )
    fireEvent.click(multi.getByRole("button", { name: /Daily summary/i }))
    fireEvent.click(multi.getByRole("button", { name: "Ben" }))
    expect(onAskBot).toHaveBeenCalledWith("bot-b", expect.any(String))
  })

  it("shows opening-chat labels while asking a bot in empty catalog and notice banners", () => {
    const onAskBot = vi.fn()
    const targetDate = new Date("2026-12-31T09:00:00Z")
    const jumpTarget = {
      kind: "next" as const,
      iso: targetDate.toISOString(),
      targetDate,
      event: { title: "Daily sync", creator: botA },
    }
    const singleJump = render(
      <ScheduleEmptyCatalog
        bots={[botA]}
        selectedBot={null}
        onAskBot={onAskBot}
        askingBot
        outsideRangeJump={jumpTarget as never}
        onJumpToSchedule={vi.fn()}
      />,
    )
    expect(singleJump.getByRole("button", { name: "Opening chat…" })).toBeDisabled()
    singleJump.unmount()

    const multiJump = render(
      <ScheduleEmptyCatalog
        bots={[botA, botB]}
        selectedBot={null}
        onAskBot={onAskBot}
        askingBot
        outsideRangeJump={jumpTarget as never}
        onJumpToSchedule={vi.fn()}
      />,
    )
    expect(multiJump.getByRole("button", { name: "Opening chat…" })).toBeDisabled()
    multiJump.unmount()

    const filtered = render(
      <ScheduleEmptyCatalog bots={[botA, botB]} selectedBot={botA} onAskBot={onAskBot} askingBot />,
    )
    expect(filtered.getByRole("button", { name: "Opening chat…" })).toBeDisabled()
    filtered.unmount()

    const noticeSingle = render(
      <ScheduleBotNotice bots={[botA]} selectedBot={null} onAskBot={onAskBot} askingBot />,
    )
    expect(noticeSingle.getByRole("button", { name: "Opening chat…" })).toBeDisabled()
    noticeSingle.unmount()

    const noticeMulti = render(
      <ScheduleBotNotice bots={[botA, botB]} selectedBot={null} onAskBot={onAskBot} askingBot />,
    )
    expect(noticeMulti.getByRole("button", { name: "Opening chat…" })).toBeDisabled()
    noticeMulti.unmount()
  })
})
