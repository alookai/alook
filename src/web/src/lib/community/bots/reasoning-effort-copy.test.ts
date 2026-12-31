import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import { getReasoningEffortLabel } from "./reasoning-effort-copy"

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("getReasoningEffortLabel", () => {
  it("maps canonical reasoning effort values in English and falls back cleanly for custom values", () => {
    expect(getReasoningEffortLabel("minimal")).toBe(m.community_bots_reasoning_effort_minimal())
    expect(getReasoningEffortLabel("low")).toBe(m.community_bots_reasoning_effort_low())
    expect(getReasoningEffortLabel("medium")).toBe(m.community_bots_reasoning_effort_medium())
    expect(getReasoningEffortLabel("high")).toBe(m.community_bots_reasoning_effort_high())
    expect(getReasoningEffortLabel("xhigh")).toBe(m.community_bots_reasoning_effort_extra_high())
    expect(getReasoningEffortLabel("  XHIGH  ")).toBe("Extra high")
    expect(getReasoningEffortLabel("turbo")).toBe("Turbo")
    expect(getReasoningEffortLabel("   ")).toBe("")
  })

  it("updates labels dynamically when switching locale to zh-CN without module-level freeze", () => {
    setLocale("zh-CN", { reload: false })
    expect(getReasoningEffortLabel("minimal")).toBe(m.community_bots_reasoning_effort_minimal())
    expect(getReasoningEffortLabel("low")).toBe(m.community_bots_reasoning_effort_low())
    expect(getReasoningEffortLabel("medium")).toBe(m.community_bots_reasoning_effort_medium())
    expect(getReasoningEffortLabel("high")).toBe(m.community_bots_reasoning_effort_high())
    expect(getReasoningEffortLabel("xhigh")).toBe(m.community_bots_reasoning_effort_extra_high())
    expect(getReasoningEffortLabel("xhigh")).not.toBe("Extra high")
  })
})
