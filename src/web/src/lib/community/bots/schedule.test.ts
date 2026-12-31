import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { handleScheduleChanged } from "@/lib/community/ws/schedule-events"
import { communityKeys } from "@/lib/query-keys"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { messageResourceFixture, singleMessageReadFixture } from "@/test/community-resource-fixtures"
import {
  formatScheduleRecurrence,
  isOccurrenceDegraded,
  isScheduleSourceDegraded,
  mapScheduleListResponse,
  presentScheduleBoundMessage,
  resolveScheduleSourceKind,
  scheduleSourceMessageQueryOptions,
  type ScheduleListResponseDto,
} from "./schedule"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }))
beforeEach(() => { apiFetchMock.mockReset() })
afterEach(() => { setLocale("en", { reload: false }) })

describe("schedule client mapping", () => {
  it("formats recurring rules into readable summaries", () => {
    expect(formatScheduleRecurrence(null)).toEqual({
      recurring: false,
      label: "One-time",
      ruleText: null,
    })
    expect(
      formatScheduleRecurrence({
        freq: "weekly",
        interval: 1,
        byWeekday: [1, 3, 5],
        count: 10,
      }),
    ).toEqual({
      recurring: true,
      label: "Weekly · Mon, Wed, Fri",
      ruleText: "10 times",
    })
    expect(formatScheduleRecurrence({ freq: "daily", interval: 2 })).toEqual({
      recurring: true,
      label: "Every 2 days",
      ruleText: null,
    })
  })

  it("maps events, occurrences, creators, and redacts inaccessible source messages", () => {
    const response: ScheduleListResponseDto = {
      creators: [
        { id: "bot_alli", handle: "@Alli#6011", name: "Alli", avatarVersion: 2, isBot: true },
        { id: "bot_elwira", handle: "@Elwira#8700", name: "Elwira", avatarVersion: 1, isBot: true },
      ],
      events: [
        {
          id: "sch_1",
          title: "Standup digest",
          description: "Post summary",
          createdBy: { id: "bot_alli", handle: "@Alli#6011", name: "Alli", avatarVersion: 2, isBot: true },
          startAt: "2026-11-26T01:00:00.000Z",
          durationMinutes: 30,
          timeZone: "Asia/Shanghai",
          recurrence: { freq: "daily", interval: 1 },
          nextRunAt: "2026-11-27T01:00:00.000Z",
          sourceMessage: {
            id: "msg_1",
            accessible: true,
            status: "accessible",
            ref: "/Alook#5620/gus-board#42",
            channelRef: "/Alook#5620/gus-board",
            seq: 42,
            preview: "Share daily update here",
          },
          lastExecution: {
            scheduledAt: "2026-11-26T01:00:00.000Z",
            status: "completed",
            ackedAt: "2026-11-26T01:04:00.000Z",
            lastError: null,
            updatedAt: "2026-11-26T01:04:00.000Z",
          },
          createdAt: "2026-11-25T04:00:00.000Z",
          updatedAt: "2026-11-25T04:00:00.000Z",
        },
        {
          id: "sch_lost",
          title: "Lost-access reminder",
          description: "",
          createdBy: { id: "bot_elwira", handle: "@Elwira#8700", name: "Elwira", avatarVersion: 1, isBot: true },
          startAt: "2026-11-26T05:00:00.000Z",
          durationMinutes: 30,
          timeZone: "Asia/Shanghai",
          recurrence: null,
          nextRunAt: null,
          sourceMessage: {
            id: "msg_deleted",
            accessible: false,
            status: "deleted",
            ref: null,
            channelRef: null,
            seq: null,
            preview: null,
          },
          lastExecution: {
            scheduledAt: "2026-11-26T05:00:00.000Z",
            status: "blocked_access",
            ackedAt: null,
            lastError: "source_deleted",
            updatedAt: "2026-11-26T05:00:01.000Z",
          },
          createdAt: "2026-11-25T04:00:00.000Z",
          updatedAt: "2026-11-25T04:00:00.000Z",
        },
        {
          id: "sch_no_access",
          title: "Revoked-access reminder",
          description: "",
          createdBy: { id: "bot_elwira", handle: "@Elwira#8700", name: "Elwira", avatarVersion: 1, isBot: true },
          startAt: "2026-11-26T06:00:00.000Z",
          durationMinutes: 30,
          timeZone: "Asia/Shanghai",
          recurrence: null,
          nextRunAt: null,
          sourceMessage: {
            id: "msg_revoked",
            accessible: false,
            status: "inaccessible",
            ref: null,
            channelRef: null,
            seq: null,
            preview: null,
          },
          lastExecution: null,
          createdAt: "2026-11-25T04:00:00.000Z",
          updatedAt: "2026-11-25T04:00:00.000Z",
        },
      ],
      occurrences: [
        {
          eventId: "sch_1",
          occurrenceKey: "sch_1:2026-11-26T01:00:00.000Z",
          startAt: "2026-11-26T01:00:00.000Z",
          endAt: "2026-11-26T01:30:00.000Z",
          runStatus: "completed",
        },
      ],
    }

    const mapped = mapScheduleListResponse(
      response,
      new Map([["bot_alli", "/avatars/alli.png"]]),
    )
    expect(mapped.creators).toHaveLength(2)
    expect(mapped.creators[0]?.avatarUrl).toBe("/avatars/alli.png")
    expect(mapped.occurrences).toHaveLength(1)
    expect(mapped.occurrences[0]?.runStatus).toBe("completed")
    expect(mapped.occurrences[0]?.event.lastExecution?.ackedAt).toBe("2026-11-26T01:04:00.000Z")
    expect(mapped.occurrences[0]?.event.sourceMessage.excerpt).toBe("Share daily update here")

    const lost = mapped.events.find((e) => e.id === "sch_lost")
    expect(lost?.sourceMessage.accessible).toBe(false)
    expect(lost?.sourceMessage.excerpt).toBeNull()
    expect(lost?.sourceMessage.channelLabel).toBeNull()
    expect(lost?.sourceMessage.unavailableReason).toContain("deleted")

    const noAccess = mapped.events.find((e) => e.id === "sch_no_access")
    expect(noAccess?.sourceMessage.sourceKind).toBe("lost_access")
    expect(noAccess?.sourceMessage.unavailableReason).toContain("lost access to this chat")
    expect(isScheduleSourceDegraded(noAccess!.sourceMessage)).toBe(true)
  })

  it("maps all 5 source branches and preserves N-1 fallback when deliveryStatus is omitted", () => {
    const baseEvent = {
      description: "",
      createdBy: { id: "bot_alli", handle: "@Alli#6011", name: "Alli", avatarVersion: 1, isBot: true },
      startAt: "2026-11-26T01:00:00.000Z",
      durationMinutes: 30,
      timeZone: "UTC",
      recurrence: null,
      nextRunAt: null,
      lastExecution: null,
      createdAt: "2026-11-25T04:00:00.000Z",
      updatedAt: "2026-11-25T04:00:00.000Z",
    }
    const response: ScheduleListResponseDto = {
      creators: [baseEvent.createdBy],
      events: [
        {
          ...baseEvent,
          id: "e_private_ok",
          title: "Hidden healthy DM",
          sourceMessage: {
            id: "m_priv",
            accessible: false,
            status: "inaccessible",
            deliveryStatus: "ready",
            ref: null,
            channelRef: null,
            seq: null,
            preview: null,
          },
        },
        {
          ...baseEvent,
          id: "e_cannot_post",
          title: "Read-only channel",
          sourceMessage: {
            id: "m_ro",
            accessible: true,
            status: "accessible",
            deliveryStatus: "cannot_post",
            ref: "/Acme#1024/announcements#8",
            channelRef: "/Acme#1024/announcements",
            channelId: "ch_ann",
            serverId: "srv_acme",
            seq: 8,
            preview: "Announcements anchor",
          },
        },
        {
          ...baseEvent,
          id: "e_lost_readable",
          title: "Kicked from server channel",
          sourceMessage: {
            id: "m_kick",
            accessible: true,
            status: "accessible",
            deliveryStatus: "lost_access",
            ref: "/Acme#1024/ops#2",
            channelRef: "/Acme#1024/ops",
            channelId: "ch_ops",
            serverId: "srv_acme",
            seq: 2,
            preview: "Ops anchor",
          },
        },
        {
          ...baseEvent,
          id: "e_deleted",
          title: "Deleted anchor",
          sourceMessage: {
            id: "m_del",
            accessible: false,
            status: "deleted",
            deliveryStatus: "message_deleted",
            ref: null,
            channelRef: null,
            seq: null,
            preview: null,
          },
        },
      ],
      occurrences: [
        {
          eventId: "e_private_ok",
          occurrenceKey: "e_private_ok:1",
          startAt: baseEvent.startAt,
          endAt: "2026-11-26T01:30:00.000Z",
          runStatus: "dispatched",
        },
        {
          eventId: "e_cannot_post",
          occurrenceKey: "e_cannot_post:1",
          startAt: baseEvent.startAt,
          endAt: "2026-11-26T01:30:00.000Z",
          runStatus: "scheduled",
        },
      ],
    }

    const mapped = mapScheduleListResponse(response)
    const byId = new Map(mapped.events.map((e) => [e.id, e]))

    expect(byId.get("e_private_ok")?.sourceMessage).toMatchObject({
      accessible: false,
      sourceKind: "private_active",
      channelLabel: null,
      excerpt: null,
      unavailableReason: null,
    })
    expect(isScheduleSourceDegraded(byId.get("e_private_ok")!.sourceMessage)).toBe(false)
    expect(isOccurrenceDegraded(mapped.occurrences[0]!)).toBe(false)

    expect(byId.get("e_cannot_post")?.sourceMessage).toMatchObject({
      accessible: true,
      sourceKind: "cannot_post",
      channelLabel: "/Acme#1024/announcements#8",
    })
    expect(isOccurrenceDegraded(mapped.occurrences[1]!)).toBe(true)

    expect(byId.get("e_lost_readable")?.sourceMessage.sourceKind).toBe("lost_access")
    expect(byId.get("e_deleted")?.sourceMessage.sourceKind).toBe("message_deleted")

    // N-1 fallback without deliveryStatus
    expect(resolveScheduleSourceKind({ accessible: true, status: "accessible" })).toBe("accessible")
    expect(resolveScheduleSourceKind({ accessible: false, status: "deleted" })).toBe("message_deleted")
    expect(resolveScheduleSourceKind({ accessible: false, status: "inaccessible" })).toBe("lost_access")
  })

  it("invalidates active schedule queries on community:schedule.changed", async () => {
    const queryClient = new QueryClient()
    const spy = vi.spyOn(queryClient, "invalidateQueries")
    await handleScheduleChanged(
      { type: "community:schedule.changed", eventId: "sch_1", reason: "updated" },
      { queryClient },
    )
    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.schedule(),
      refetchType: "active",
    })
  })

  it("presents a hydrated DM bound message content with profile avatar without reply quote", () => {
    const bound = messageResourceFixture({
      id: "msg_dm_14",
      channelId: "dm_alli",
      seq: 14,
      authorId: "user_gus",
      authorName: "Gus",
      authorAvatarVersion: 2,
      content: "Yes! Include blockers and open PRs.",
      replyToId: "msg_parent",
      replyTo: { id: "msg_parent", authorId: "bot_alli", authorName: "Alli", deleted: false },
    })
    const presented = presentScheduleBoundMessage(singleMessageReadFixture(bound))

    expect(presented.id).toBe("msg_dm_14")
    expect(presented.authorName).toBe("Gus")
    expect(presented.content).toBe("Yes! Include blockers and open PRs.")
    expect("replyTo" in presented).toBe(false)
  })

  it("loads schedule source message via anchorSeq list or direct message get", async () => {
    const { client } = await createCommunityQueryOwner()
    const msg = messageResourceFixture({ id: "msg_7", channelId: "ch_1", seq: 7, content: "Hello" })
    apiFetchMock.mockResolvedValueOnce({ messages: [msg], profiles: singleMessageReadFixture(msg).profiles })
    const bySeq = await client.query(
      scheduleSourceMessageQueryOptions({ messageId: "msg_7", channelId: "ch_1", seq: 7 }),
    )
    expect(bySeq.content).toBe("Hello")
    expect(apiFetchMock.mock.calls[0]?.[0]).toBe("/api/community/channels/ch_1/messages?anchorSeq=7&limit=1")
    apiFetchMock.mockResolvedValueOnce(singleMessageReadFixture(msg))
    const byId = await client.query(scheduleSourceMessageQueryOptions("msg_7"))
    expect(byId.id).toBe("msg_7")
    expect(apiFetchMock.mock.calls[1]?.[0]).toBe("/api/community/messages/msg_7")
  })

  it("localizes every recurrence frequency, interval, weekday, until, and count branch", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })

      expect(formatScheduleRecurrence({ freq: "hourly", interval: 1 })).toEqual({
        recurring: true,
        label: m.community_schedule_recurrence_hourly(),
        ruleText: null,
      })
      expect(formatScheduleRecurrence({ freq: "hourly", interval: 3 })).toEqual({
        recurring: true,
        label: m.community_schedule_recurrence_every_hours({ count: 3 }),
        ruleText: null,
      })
      expect(formatScheduleRecurrence({ freq: "daily", interval: 1 })).toEqual({
        recurring: true,
        label: m.community_schedule_recurrence_daily(),
        ruleText: null,
      })
      expect(formatScheduleRecurrence({ freq: "weekly", interval: 1, byWeekday: [] })).toEqual({
        recurring: true,
        label: m.community_schedule_recurrence_weekly(),
        ruleText: null,
      })
      const allDays = [
        m.community_schedule_weekday_sun(),
        m.community_schedule_weekday_mon(),
        m.community_schedule_weekday_tue(),
        m.community_schedule_weekday_wed(),
        m.community_schedule_weekday_thu(),
        m.community_schedule_weekday_fri(),
        m.community_schedule_weekday_sat(),
      ].join(", ")
      expect(
        formatScheduleRecurrence({
          freq: "weekly",
          interval: 2,
          byWeekday: [0, 1, 2, 3, 4, 5, 6],
          count: 1,
        }),
      ).toEqual({
        recurring: true,
        label: `${m.community_schedule_recurrence_every_weeks({ count: 2 })} · ${allDays}`,
        ruleText: m.community_schedule_recurrence_count_one(),
      })
      expect(formatScheduleRecurrence({ freq: "weekly", interval: 2 })).toEqual({
        recurring: true,
        label: m.community_schedule_recurrence_every_weeks({ count: 2 }),
        ruleText: null,
      })
      expect(
        formatScheduleRecurrence({
          freq: "monthly",
          interval: 1,
          untilAt: "2026-12-31T00:00:00.000Z",
        }),
      ).toMatchObject({
        recurring: true,
        label: m.community_schedule_recurrence_monthly(),
      })
      expect(
        formatScheduleRecurrence({
          freq: "monthly",
          interval: 3,
          untilAt: "not-a-date",
        }),
      ).toEqual({
        recurring: true,
        label: m.community_schedule_recurrence_every_months({ count: 3 }),
        ruleText: null,
      })
    }
  })
})
