import * as msgs from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import {
  buildTaskDetailTimeline,
  formatTaskBlockerTooltip,
  formatTaskHolderTooltip,
  formatTaskLocationLabel,
  partitionTaskBlockersForViewer,
  taskChannelPillMeta,
  type BotTaskEvent,
} from "./bot-task"

afterEach(() => {
  setLocale("en", { reload: false })
})

function makeEvent(id: string, kind: BotTaskEvent["kind"], createdAt: string): BotTaskEvent {
  return { id, botId: "b1", botName: "Alli", kind, createdAt }
}

describe("bot-task localization", () => {
  it("localizes every task timeline event label dynamically across locales", () => {
    const events: BotTaskEvent[] = [
      makeEvent("e1", "marked", "2026-12-01T00:01:00.000Z"),
      makeEvent("e2", "blocked", "2026-12-01T00:02:00.000Z"),
      makeEvent("e3", "hold", "2026-12-01T00:03:00.000Z"),
      makeEvent("e4", "resumed", "2026-12-01T00:04:00.000Z"),
      makeEvent("e5", "progress", "2026-12-01T00:05:00.000Z"),
      makeEvent("e6", "done", "2026-12-01T00:06:00.000Z"),
    ]

    const enLabels = buildTaskDetailTimeline(null, [], events).map((item) =>
      item.kind === "event" ? item.actionLabel : "",
    )
    expect(enLabels).toEqual([
      msgs.community_bots_task_event_started(),
      msgs.community_bots_task_event_blocked(),
      msgs.community_bots_task_event_hold(),
      msgs.community_bots_task_event_resumed(),
      msgs.community_bots_task_event_progress(),
      msgs.community_bots_task_event_finished(),
    ])

    setLocale("zh-CN", { reload: false })
    const zhLabels = buildTaskDetailTimeline(null, [], events).map((item) =>
      item.kind === "event" ? item.actionLabel : "",
    )
    expect(zhLabels).toEqual([
      msgs.community_bots_task_event_started(),
      msgs.community_bots_task_event_blocked(),
      msgs.community_bots_task_event_hold(),
      msgs.community_bots_task_event_resumed(),
      msgs.community_bots_task_event_progress(),
      msgs.community_bots_task_event_finished(),
    ])
    expect(zhLabels[0]).not.toBe(enLabels[0])
  })

  it("localizes blocker/holder tooltips and channel/DM/group location metadata", () => {
    expect(formatTaskBlockerTooltip([])).toBeUndefined()
    expect(formatTaskHolderTooltip([])).toBeUndefined()
    expect(formatTaskBlockerTooltip([{ name: "Alice" }, { name: "Bob" }]))
      .toBe(msgs.community_bots_tasks_waiting_on_target({ target: "Alice, Bob" }))
    expect(formatTaskBlockerTooltip([{ name: "Alice" }], "also waiting on"))
      .toBe("Also waiting on Alice")
    expect(formatTaskHolderTooltip([{ name: "Lin" }]))
      .toBe(msgs.community_bots_tasks_held_by_target({ target: "Lin" }))

    setLocale("zh-CN", { reload: false })
    expect(formatTaskBlockerTooltip([{ name: "Alice" }]))
      .toBe(msgs.community_bots_tasks_waiting_on_target({ target: "Alice" }))
    expect(formatTaskHolderTooltip([{ name: "Lin" }]))
      .toBe(msgs.community_bots_tasks_held_by_target({ target: "Lin" }))

    expect(taskChannelPillMeta({ channelName: null, channelType: "group_dm", participants: [] }))
      .toEqual({
        showIcon: true,
        icon: "group",
        serverPrefix: msgs.community_shell_quick_switcher_kind_group(),
        label: msgs.community_shell_inbox_group_chat(),
      })

    expect(taskChannelPillMeta({ channelName: null, channelType: "dm", participants: [] }))
      .toEqual({
        showIcon: false,
        serverPrefix: msgs.community_shell_quick_switcher_kind_dm(),
        label: `@${msgs.community_bots_privacy_bot_label()}`,
      })

    expect(formatTaskLocationLabel({ channelName: "Maya", channelType: "dm", participants: [] }))
      .toBe(`${msgs.community_shell_quick_switcher_kind_dm()} · Maya`)

    expect(taskChannelPillMeta({ channelName: null, channelType: "text", participants: [] }, null))
      .toEqual({
        showIcon: true,
        serverPrefix: undefined,
        label: msgs.community_bots_task_channel_fallback(),
      })
    expect(formatTaskLocationLabel({ channelName: null, channelType: "text", participants: [] }, null))
      .toBe(`/ ${msgs.community_bots_task_channel_fallback()}`)
  })

  it("partitions blockedBy across all 5 viewer shapes and non-blocked statuses", () => {
    const viewer = { id: "u_me", name: "Alex" }
    const jordan = { id: "u_jordan", name: "Jordan" }
    const maya = { id: "u_maya", name: "Maya" }
    const blankOther = { id: "u_blank", name: "   " }

    // 1. Self-only
    expect(partitionTaskBlockersForViewer({ status: "blocked", blockedBy: [viewer] }, "u_me")).toEqual({
      isBlockedByViewer: true,
      otherNamed: [],
    })

    // 2. Self + others (both orders, filtering out blank other names)
    expect(
      partitionTaskBlockersForViewer({ status: "blocked", blockedBy: [viewer, jordan, blankOther] }, "u_me"),
    ).toEqual({
      isBlockedByViewer: true,
      otherNamed: [jordan],
    })
    expect(
      partitionTaskBlockersForViewer({ status: "blocked", blockedBy: [jordan, viewer, maya] }, "u_me"),
    ).toEqual({
      isBlockedByViewer: true,
      otherNamed: [jordan, maya],
    })

    // 3. Others-only
    expect(partitionTaskBlockersForViewer({ status: "blocked", blockedBy: [jordan, maya] }, "u_me")).toEqual({
      isBlockedByViewer: false,
      otherNamed: [jordan, maya],
    })

    // 4. Empty / blank names
    expect(partitionTaskBlockersForViewer({ status: "blocked", blockedBy: [] }, "u_me")).toEqual({
      isBlockedByViewer: false,
      otherNamed: [],
    })
    expect(partitionTaskBlockersForViewer({ status: "blocked", blockedBy: undefined }, "u_me")).toEqual({
      isBlockedByViewer: false,
      otherNamed: [],
    })
    expect(partitionTaskBlockersForViewer({ status: "blocked", blockedBy: [blankOther] }, "u_me")).toEqual({
      isBlockedByViewer: false,
      otherNamed: [],
    })
    expect(
      partitionTaskBlockersForViewer({ status: "blocked", blockedBy: [{ id: "u_me", name: "  " }] }, "u_me"),
    ).toEqual({
      isBlockedByViewer: true,
      otherNamed: [],
    })

    // 5. Missing / null / empty viewerUserId fails closed
    expect(partitionTaskBlockersForViewer({ status: "blocked", blockedBy: [viewer] })).toEqual({
      isBlockedByViewer: false,
      otherNamed: [viewer],
    })
    expect(partitionTaskBlockersForViewer({ status: "blocked", blockedBy: [viewer] }, null)).toEqual({
      isBlockedByViewer: false,
      otherNamed: [viewer],
    })
    expect(partitionTaskBlockersForViewer({ status: "blocked", blockedBy: [viewer] }, "")).toEqual({
      isBlockedByViewer: false,
      otherNamed: [viewer],
    })

    // Non-blocked statuses always return empty
    expect(partitionTaskBlockersForViewer({ status: "running", blockedBy: [viewer] }, "u_me")).toEqual({
      isBlockedByViewer: false,
      otherNamed: [],
    })
    expect(partitionTaskBlockersForViewer({ status: "hold", blockedBy: [viewer] }, "u_me")).toEqual({
      isBlockedByViewer: false,
      otherNamed: [],
    })
  })
})
