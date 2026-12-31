import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import React from "react"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { render as renderDom, setupUser, waitFor, within } from "@/test/react-dom-harness"

import { BotActivityRow } from "./bot-activity-row"
import type { AuditEvent } from "@/hooks/community/use-bot-audit-log"

let mobile = false
beforeEach(() => {
  mobile = false
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("max-width: 639px") && mobile, media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn() })))
})
afterEach(() => {
  setLocale("en", { reload: false })
  vi.unstubAllGlobals()
})

function render(event: AuditEvent) {
  return renderDom(React.createElement(BotActivityRow, { event }))
}

function rowText(renderer: ReturnType<typeof renderDom>, testid: string): string {
  return renderer.getByTestId(testid).textContent!.replace(/\s+/g, " ").trim()
}

function modelRowText(renderer: ReturnType<typeof renderDom>): string {
  return rowText(renderer, "bot-activity-event-model_changed")
}

describe("BotActivityRow — text and historical thinking", () => {
  function textEvent(payload: unknown, kind: "text" | "thinking" = "text"): AuditEvent {
    return { id: "text-1", kind, payload, sessionId: null, launchId: null, createdAt: "2026-10-14T00:00:00.000Z" }
  }

  it("renders the retained Unicode body literally without interpreting markup", () => {
    const text = "Body🙂\n<script>private body</script>"
    const renderer = render(textEvent({ text, truncated: false, chars: [...text].length }))
    expect(renderer.getByTestId("bot-activity-event-text").textContent).toBe(text)
    expect(renderer.container.querySelector("script")).toBeNull()
    expect(renderer.container).not.toHaveTextContent("Truncated")
    expect(renderer.container.querySelector('[aria-label="text"]')).not.toBeNull()
  })

  it("shows retention truncation even when the short retained prefix fits the row", () => {
    const renderer = render(textEvent({ text: "short prefix", truncated: true, chars: 200 }))
    expect(renderer.getByTestId("bot-activity-event-text")).toHaveTextContent("short prefix")
    expect(renderer.getByTestId("bot-activity-event-text").querySelector("button")).toBeEnabled()
    expect(renderer.container).toHaveTextContent("Truncated")
  })

  it("keeps historical thinking readable without relabeling it as text", () => {
    const renderer = render(textEvent({ text: "retained thinking", truncated: false, chars: 17 }, "thinking"))
    expect(renderer.container).toHaveTextContent("retained thinking")
    expect(renderer.container.querySelector('[aria-label="think"]')).not.toBeNull()
    expect(renderer.container.querySelector('[data-testid="bot-activity-event-text"]')).toBeNull()
  })
})

describe("BotActivityRow — model_changed", () => {
  it("renders the raw stored ids from → to", () => {
    const renderer = render({
      id: "e1",
      kind: "model_changed",
      payload: { from: "claude-opus-4-6", to: "claude-sonnet-4-6" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    expect(modelRowText(renderer)).toContain("claude-opus-4-6")
    expect(modelRowText(renderer)).toContain("→")
    expect(modelRowText(renderer)).toContain("claude-sonnet-4-6")
  })

  it("substitutes the literal `default` for a null `from`", () => {
    const renderer = render({
      id: "e2",
      kind: "model_changed",
      payload: { from: null, to: "claude-sonnet-4-6" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    expect(modelRowText(renderer)).toContain("default")
    expect(modelRowText(renderer)).toContain("claude-sonnet-4-6")
  })
})

describe("BotActivityRow — concrete command copy", () => {
  it("renders plain-language action copy", () => {
    const renderer = render({
      id: "e-cli",
      kind: "cli_invocation",
      payload: { subcommand: "inboxPull" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    expect(renderer.container).toHaveTextContent("Checked inbox")
  })

  it("renders the plain-language tool name", () => {
    const renderer = render({
      id: "e-tool",
      kind: "tool_call",
      payload: { name: "Read", target: "/tmp/notes.md" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    expect(renderer.container).toHaveTextContent("Read a file")
  })
})

describe("BotActivityRow — turn_interrupt", () => {
  it("states daemon acceptance without claiming the turn is already idle", () => {
    const renderer = render({
      id: "e-stop",
      kind: "turn_interrupt",
      payload: { status: "accepted" },
      sessionId: "session-1",
      launchId: "launch-1",
      createdAt: "2026-09-01T14:00:00.000Z",
    })
    const text = rowText(renderer, "bot-activity-event-turn_interrupt")
    expect(text).toContain("Stopping")
    expect(text).toContain("waiting for the current reply to finish")
  })
})

describe("BotActivityRow — provider_changed", () => {
  function providerRowText(renderer: ReturnType<typeof renderDom>): string {
    return rowText(renderer, "bot-activity-event-provider_changed")
  }

  it("renders readable AI agent labels from → to", () => {
    const renderer = render({
      id: "e5",
      kind: "provider_changed",
      payload: { from: "claude", to: "codex" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    expect(providerRowText(renderer)).toContain("Claude")
    expect(providerRowText(renderer)).toContain("→")
    expect(providerRowText(renderer)).toContain("Codex")
  })
})

describe("BotActivityRow — error", () => {
  it("renders the failure message plus the code · model detail", () => {
    const renderer = render({
      id: "e3",
      kind: "error",
      payload: {
        scope: "handshake_timeout",
        code: "handshake_timeout",
        message: "No response 60s after launch — the runtime may be misconfigured.",
        model: "claude-bogus",
      },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    const text = rowText(renderer, "bot-activity-event-error")
    expect(text).toContain("No response 60s after launch")
    expect(text).toContain("Connection timed out")
    expect(text).not.toContain("handshake_timeout")
    expect(text).toContain("claude-bogus")
  })

  it("drops unmapped internal error codes while keeping the failure message", () => {
    const renderer = render({
      id: "e3b",
      kind: "error",
      payload: {
        scope: "internal_scope",
        code: "unmapped_internal_code",
        message: "Something went wrong",
      },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    const text = rowText(renderer, "bot-activity-event-error")
    expect(text).toBe("Something went wrong")
    expect(text).not.toContain("unmapped_internal_code")
    expect(text).not.toContain("internal_scope")
  })

  it("falls back gracefully when payload fields are missing", () => {
    const renderer = render({
      id: "e4",
      kind: "error",
      payload: {},
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    const text = rowText(renderer, "bot-activity-event-error")
    expect(text).toContain("Something went wrong")
  })

  it("maps vendor-prefixed and shared error codes via SSOT and ignores prototype keys", () => {
    const prefixed = render({
      id: "e5",
      kind: "error",
      payload: { code: "codex.usage_limit_exceeded", message: "Quota hit", model: "gpt-5" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    expect(rowText(prefixed, "bot-activity-event-error")).toContain("Usage limit exceeded · gpt-5")
    prefixed.unmount()

    const promptFailed = render({
      id: "e6",
      kind: "error",
      payload: { code: "agy.prompt_failed", message: "Could not send" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    expect(rowText(promptFailed, "bot-activity-event-error")).toContain(
      "Couldn't send message to AI",
    )
    promptFailed.unmount()

    const protoErr = render({
      id: "e7",
      kind: "error",
      payload: { code: "toString", message: "Unexpected" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    expect(rowText(protoErr, "bot-activity-event-error")).toBe("Unexpected")
    protoErr.unmount()

    const protoTool = render({
      id: "e8",
      kind: "tool_call",
      payload: { name: "constructor", target: "app.ts" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-07-26T00:00:00.000Z",
    })
    expect(protoTool.container).toHaveTextContent("Used a tool")
    expect(protoTool.container).toHaveTextContent("app.ts")
    expect(protoTool.container).not.toHaveTextContent("function")
  })
})

describe("BotActivityRow — wake_trigger", () => {
  it("renders webhook trigger wakes with provider, trigger name, and summary", () => {
    const renderer = render({
      id: "e-wh-1",
      kind: "wake_trigger",
      payload: {
        reason: "webhook",
        triggerId: "wh_1",
        triggerName: "alook CI",
        provider: "github",
        eventType: "workflow_run.completed",
        summary: "alookai/alook: CI failure (#1496)",
      },
      sessionId: null,
      launchId: "whd_1",
      createdAt: "2026-11-28T05:00:00.000Z",
    })
    expect(rowText(renderer, "bot-activity-event-wake_trigger")).toBe(
      "Triggered by GitHub · alook CI — alookai/alook: CI failure (#1496)",
    )
  })

  it("avoids duplicating provider name when trigger name matches provider label", () => {
    const renderer = render({
      id: "e-wh-2",
      kind: "wake_trigger",
      payload: {
        reason: "webhook",
        triggerId: "wh_2",
        triggerName: "Stripe",
        provider: "stripe",
        eventType: "invoice.payment_failed",
        summary: "Stripe invoice.payment_failed",
      },
      sessionId: null,
      launchId: "whd_2",
      createdAt: "2026-11-28T05:00:00.000Z",
    })
    expect(rowText(renderer, "bot-activity-event-wake_trigger")).toBe(
      "Triggered by Stripe — Stripe invoice.payment_failed",
    )
  })

  it("renders scheduled task wakes with title and optional channel ref", () => {
    const renderer = render({
      id: "e-sch-1",
      kind: "wake_trigger",
      payload: {
        reason: "schedule",
        scheduleId: "sch_1",
        runId: "run_1",
        title: "Daily triage",
        channel: "/Alook#5620/general",
        seq: 42,
      },
      sessionId: null,
      launchId: "schrun_run_1",
      createdAt: "2026-11-28T05:00:00.000Z",
    })
    expect(rowText(renderer, "bot-activity-event-wake_trigger")).toBe(
      "Scheduled · Daily triage in Alook / #general #42",
    )
  })

  it("renders IM trigger wakes for DM and group messages", async () => {
    const dmRenderer = render({
      id: "e-im-1",
      kind: "wake_trigger",
      payload: {
        reason: "im",
        triggerId: "im_1",
        triggerName: "Telegram",
        platform: "telegram",
        senderLabel: "Alice",
        summary: "帮我看下 PR #1514",
      },
      sessionId: null,
      launchId: "im_1",
      createdAt: "2026-11-28T05:00:00.000Z",
    })
    expect(rowText(dmRenderer, "bot-activity-event-wake_trigger")).toBe(
      "Telegram · Alice — 帮我看下 PR #1514",
    )
    dmRenderer.unmount()

    const groupRenderer = render({
      id: "e-im-2",
      kind: "wake_trigger",
      payload: {
        reason: "im",
        triggerId: "im_2",
        triggerName: "Feishu",
        platform: "feishu",
        senderLabel: "Bob",
        chatLabel: "#release",
        summary: "Ship build 42?",
      },
      sessionId: null,
      launchId: "im_2",
      createdAt: "2026-11-28T05:01:00.000Z",
    })
    expect(rowText(groupRenderer, "bot-activity-event-wake_trigger")).toBe(
      "Feishu · #release · Bob — Ship build 42?",
    )
    groupRenderer.unmount()

    const larkRenderer = render({
      id: "e-im-lark",
      kind: "wake_trigger",
      payload: {
        reason: "im",
        triggerId: "im_lk",
        triggerName: "Lark",
        platform: "lark",
        senderLabel: "Carol",
        summary: "Global launch ready",
      },
      sessionId: null,
      launchId: "im_lk",
      createdAt: "2026-11-28T05:01:30.000Z",
    })
    expect(rowText(larkRenderer, "bot-activity-event-wake_trigger")).toBe(
      "Lark · Carol — Global launch ready",
    )
    larkRenderer.unmount()

    const rawWechatId = "o9cq801234567890abcdef1234a1b2@im.wechat"
    const opaqueRenderer = render({
      id: "e-im-3",
      kind: "wake_trigger",
      payload: {
        reason: "im",
        triggerId: "im_3",
        triggerName: "WeChat",
        platform: "wechat",
        senderLabel: rawWechatId,
        summary: "Check the build log",
      },
      sessionId: null,
      launchId: "im_3",
      createdAt: "2026-11-28T05:02:00.000Z",
    })
    expect(rowText(opaqueRenderer, "bot-activity-event-wake_trigger")).toBe(
      "WeChat · o9cq80…a1b2 — Check the build log",
    )
    const user = setupUser()
    await user.hover(opaqueRenderer.getByRole("button"))
    await waitFor(() =>
      expect(opaqueRenderer.getByRole("tooltip").textContent).toBe(
        `WeChat · ${rawWechatId} — Check the build log`,
      ),
    )
    opaqueRenderer.unmount()
  })

  it.each([
    ["channel", "mention", "/Alook#5620/gus-uiux", 4076, "@gus#1813", "Mentioned by @gus#1813 in Alook / #gus-uiux #4076"],
    ["side thread", "mention", "/Alook#5620/gus-board/#3060", 3, "@gus#1813", "Mentioned by @gus#1813 in Alook / #gus-board / #3060 #3"],
    ["DM", "unread", "/.dm/Alli#6011", 14, "@Alli#6011", "Woken by @Alli#6011 in DM / @Alli #14"],
    ["group chat", "unread", "/.group/grp_123", 7, "@gus#1813", "Woken by @gus#1813 in Group Chat #7"],
    ["Background tasks", "unread", "/.local/clones", 9, "@Alli#6011", "Woken by @Alli#6011 in Background tasks #9"],
    ["Background tasks thread", "unread", "/.local/clones/#4", 9, "@Alli#6011", "Woken by @Alli#6011 in Background tasks / #4 #9"],
  ] as const)("renders %s wake with #seq preserved and no internal prefix leak", (_label, reason, channel, seq, senderHandle, expected) => {
    const renderer = render({
      id: `e-chat-${seq}`,
      kind: "wake_trigger",
      payload: { reason, messageId: `m_${seq}`, channel, seq, senderId: "u_1", senderHandle },
      sessionId: null,
      launchId: `l_${seq}`,
      createdAt: "2026-11-28T05:00:00.000Z",
    })
    const text = rowText(renderer, "bot-activity-event-wake_trigger")
    expect(text).toBe(expected)
    expect(text).not.toMatch(/\.local|\.work|\bclones\b|wt_123/i)
    renderer.unmount()
  })
})


describe("BotActivityRow native detail owners", () => {
  const detailEvent = (id: string, text: string): AuditEvent => ({ id, kind: "thinking", payload: { text }, sessionId: null, launchId: null, createdAt: "2026-10-14T00:00:00.000Z" })
  it("opens each desktop row's complete retained text with CSS-only row ellipsis", async () => {
    const first = "first row🙂\nfull second line", second = "other row content"
    const view = renderDom(React.createElement("div", null, React.createElement(BotActivityRow, { event: detailEvent("one", first) }), React.createElement(BotActivityRow, { event: detailEvent("two", second) })))
    const user = setupUser()
    const [one, two] = view.getAllByRole("button")
    expect(one.querySelector("span")).toHaveClass("truncate")
    expect(two.querySelector("span")).toHaveClass("truncate")
    expect(view.container.querySelector('[aria-label="think"]')).toHaveClass("select-none")
    await user.hover(one)
    await waitFor(() => expect(view.getByRole("tooltip").textContent).toBe(first))
    expect(view.getByRole("tooltip").querySelector('[data-slot="scroll-area-viewport"]')).toHaveClass("select-text")
    await user.unhover(one)
    await user.hover(two)
    await waitFor(() => expect(view.getByRole("tooltip").textContent).toBe(second))
    expect(view.getByRole("tooltip")).not.toHaveClass("truncate")
  })
  it("opens the exact mobile row in a dialog and returns focus only on keyboard close", async () => {
    mobile = true
    const text = "mobile retained🙂\ncomplete content"
    const view = render(detailEvent("mobile", text)), user = setupUser()
    const trigger = view.getByRole("button")
    await user.click(trigger)
    const dialog = view.getByRole("dialog")
    expect(within(dialog).getByTestId("bot-activity-detail").textContent).toBe(text)
    expect(within(dialog).getByTestId("bot-activity-detail")).toHaveClass("whitespace-pre-wrap", "select-text")
    expect(view.queryByRole("tooltip")).toBeNull()
    await user.click(within(dialog).getByRole("button", { name: "Close" }))
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull())
    expect(document.activeElement).toBe(document.body)
    await user.click(trigger)
    expect(view.getByRole("dialog")).toBeInTheDocument()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it("localizes lifecycle resets, fallback wake triggers, and singular omitted chars across locales", async () => {
    setLocale("zh-CN", { reload: false })

    const resetReq = render({
      id: "lc-1",
      kind: "session_reset",
      payload: {},
      sessionId: null,
      launchId: null,
      createdAt: "2026-10-14T00:00:00.000Z",
    })
    expect(rowText(resetReq, "bot-activity-event-session_reset")).toContain(
      m.community_bots_activity_fresh_requested_lead(),
    )
    resetReq.unmount()

    const resetDone = render({
      id: "lc-2",
      kind: "nap",
      payload: {},
      sessionId: null,
      launchId: null,
      createdAt: "2026-10-14T00:00:00.000Z",
    })
    expect(rowText(resetDone, "bot-activity-event-nap")).toContain(
      m.community_bots_activity_fresh_started_lead(),
    )
    resetDone.unmount()

    const imFallback = render({
      id: "w-im-fb",
      kind: "wake_trigger",
      payload: { reason: "im", triggerId: "t1", triggerName: "", senderLabel: "Sam" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-10-14T00:00:00.000Z",
    })
    expect(rowText(imFallback, "bot-activity-event-wake_trigger")).toContain(
      m.community_bots_triggers_tab_messaging(),
    )
    imFallback.unmount()

    const whNoSummary = render({
      id: "w-wh-ns",
      kind: "wake_trigger",
      payload: { reason: "webhook", triggerId: "w1", provider: "generic", triggerName: "", summary: "" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-10-14T00:00:00.000Z",
    })
    expect(rowText(whNoSummary, "bot-activity-event-wake_trigger")).toBe(
      `${m.community_bots_activity_triggered_by()} ${m.community_bots_activity_trigger_fallback()}`,
    )
    whNoSummary.unmount()

    const schedNoChannel = render({
      id: "w-sched-nc",
      kind: "wake_trigger",
      payload: { reason: "schedule", scheduleId: "s1", title: "Daily" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-10-14T00:00:00.000Z",
    })
    expect(rowText(schedNoChannel, "bot-activity-event-wake_trigger")).toBe(
      `${m.community_schedule_heading()} · Daily`,
    )
    schedNoChannel.unmount()

    const chatNoChannel = render({
      id: "w-chat-nc",
      kind: "wake_trigger",
      payload: { reason: "unread", senderHandle: "@alice#1234", channel: "" },
      sessionId: null,
      launchId: null,
      createdAt: "2026-10-14T00:00:00.000Z",
    })
    expect(rowText(chatNoChannel, "bot-activity-event-wake_trigger")).toContain(
      m.community_bots_activity_conversation_unavailable(),
    )
    chatNoChannel.unmount()

    const oneOmitted = render({
      id: "txt-1-omitted",
      kind: "text",
      payload: { text: "ab", truncated: true, chars: 3 },
      sessionId: null,
      launchId: null,
      createdAt: "2026-10-14T00:00:00.000Z",
    })
    expect(oneOmitted.getByTestId("bot-activity-event-text").textContent).toContain(
      m.community_bots_activity_truncated(),
    )
    const user = setupUser()
    await user.hover(oneOmitted.getByRole("button"))
    await waitFor(() =>
      expect(oneOmitted.getByRole("tooltip").textContent).toContain(
        m.community_bots_activity_omitted_char_one({ count: 1 }),
      ),
    )
    oneOmitted.unmount()
  })
})
