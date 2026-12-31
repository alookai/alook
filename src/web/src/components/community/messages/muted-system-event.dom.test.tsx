import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import { fireEvent, render, screen } from "@testing-library/react"
import { installMatchMediaMock } from "@/test/react-dom-harness"
import { Message } from "./message"
import { MutedSystemEventFoldRow, MutedSystemEventRow } from "./muted-system-event"
import { mutedSystemEventFromMessage, privateEventFromAuditEvent, type PrivateEventItem } from "@/lib/community/private-events"
import { flattenMessageItems } from "@/lib/community/messages/message-list-items"
import type { Msg } from "@/lib/community/models/message"
import { CommunityTestProvider } from "@/test/community-owner-fixture"

beforeAll(() => {
  installMatchMediaMock(false)
})

function privateEvent(overrides: Partial<PrivateEventItem> = {}): PrivateEventItem {
  return {
    id: "pe-1",
    eventKind: "webhook",
    source: "Sentry",
    summary: "TypeError in /api/ws-do (12 events)",
    provider: "sentry",
    createdAt: "2026-11-30T05:45:00.000Z",
    ...overrides,
  }
}

describe("MutedSystemEventRow and MutedSystemEventFoldRow", () => {
  it("renders a single-line, flush-left, non-interactive row with the real provider icon", () => {
    const { container } = render(<MutedSystemEventRow event={privateEvent()} />)

    const row = container.querySelector('[data-private-system-event="webhook"]')
    expect(row).not.toBeNull()
    const providerWrap = row?.querySelector('[data-private-event-provider="sentry"]')
    expect(providerWrap).not.toBeNull()
    expect(providerWrap?.className).not.toContain("saturate-")
    expect(row?.textContent).toContain("Sentry")
    expect(row?.textContent).toContain("TypeError in /api/ws-do (12 events)")
    expect(row?.querySelector(".truncate")).not.toBeNull()
    expect(row?.querySelector("a")).toBeNull()
    expect(row?.querySelector("button")).toBeNull()
    expect(row?.querySelector(".w-10")).not.toBeNull()
    expect(row?.querySelector("[data-private-event-repeat-count]")).toBeNull()
  })

  it("renders a quiet repeat multiplier when consecutive identical events are collapsed", () => {
    const { container } = render(<MutedSystemEventRow event={privateEvent({ repeatCount: 4 })} />)

    const badge = container.querySelector('[data-private-event-repeat-count="4"]')
    expect(badge?.textContent).toBe("×4")
  })

  it("uses Schedule icon, matches compact gutter width, and supports fallback kinds", () => {
    const { container, rerender } = render(
      <MutedSystemEventRow
        event={privateEvent({
          id: "pe-schedule",
          eventKind: "schedule",
          source: "Schedule",
          summary: "Product review prep",
          provider: undefined,
        })}
        avatarSize={32}
      />,
    )

    const schedRow = container.querySelector('[data-private-system-event="schedule"]')
    expect(schedRow).not.toBeNull()
    expect(schedRow?.querySelector(".w-8")).not.toBeNull()
    expect(schedRow?.querySelector('[data-private-event-provider]')).toBeNull()

    rerender(
      <MutedSystemEventRow
        event={privateEvent({
          id: "pe-im-fallback",
          eventKind: "im",
          source: "Messaging",
          summary: "Incoming message",
          provider: undefined,
        })}
        avatarSize={36}
      />,
    )

    const imRow = container.querySelector('[data-private-system-event="im"]')
    expect(imRow).not.toBeNull()
    expect(imRow?.textContent).toContain("Incoming message")
  })

  it("toggles collapsed/expanded burst state in place with concise single-line copy", () => {
    const onToggle = vi.fn()
    const { rerender } = render(
      <MutedSystemEventFoldRow
        count={3}
        expanded={false}
        onToggle={onToggle}
      />,
    )

    const button = screen.getByRole("button", { name: "3 earlier events" })
    expect(button.getAttribute("aria-expanded")).toBe("false")
    expect(button.querySelector(".truncate")).not.toBeNull()
    fireEvent.click(button)
    expect(onToggle).toHaveBeenCalledTimes(1)

    rerender(
      <MutedSystemEventFoldRow
        count={3}
        expanded={true}
        onToggle={onToggle}
      />,
    )

    const expandedButton = screen.getByRole("button", { name: "Hide 3 earlier events" })
    expect(expandedButton.getAttribute("aria-expanded")).toBe("true")
  })

  it("maps group chat system messages onto MutedSystemEventRow with avatar gutter and deduplicated actor", () => {
    const created = mutedSystemEventFromMessage({
      id: "sys-1",
      authorName: "gus",
      content: "Created the group and added Gener, Claudette",
      createdAt: "2026-12-03T19:03:00.000Z",
    })
    expect(created).toMatchObject({
      id: "sys-1",
      eventKind: "system",
      source: "gus",
      summary: "Created the group and added Gener, Claudette",
      systemIcon: "users",
    })

    const left = mutedSystemEventFromMessage({
      id: "sys-2",
      authorName: "Nova",
      content: "Nova left the group",
      createdAt: "2026-12-03T19:05:00.000Z",
    })
    expect(left).toMatchObject({
      id: "sys-2",
      eventKind: "system",
      source: "Nova",
      summary: "left the group",
      systemIcon: "user-minus",
    })

    const renamed = mutedSystemEventFromMessage({
      id: "sys-3",
      authorName: "gus",
      content: 'Renamed the group to "Launch Crew"',
      createdAt: "2026-12-03T19:06:00.000Z",
    })
    expect(renamed.systemIcon).toBe("pencil")

    const { container } = render(
      <>
        <MutedSystemEventRow event={created} />
        <MutedSystemEventRow event={left} />
      </>,
    )
    const rows = container.querySelectorAll('[data-private-system-event="system"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.querySelector(".w-10")).not.toBeNull()
    expect(rows[0]?.textContent).toContain("gus")
    expect(rows[0]?.textContent).toContain("Created the group and added Gener, Claudette")
    expect(rows[1]?.textContent).toContain("Nova")
    expect(rows[1]?.textContent).not.toContain("Nova Nova")
    expect(rows[1]?.textContent).toContain("left the group")
  })

  it("renders shortened opaque IM sender inline so message body stays visible while keeping full title on hover", () => {
    const rawSender = "o9cq801234567890abcdef1234a1b2@im.wechat"
    const mapped = privateEventFromAuditEvent({
      id: "bae_im_row",
      kind: "wake_trigger",
      sessionId: null,
      launchId: "del_im_row",
      createdAt: "2026-12-10T16:28:00.000Z",
      payload: {
        reason: "im",
        triggerId: "wh_wc",
        triggerName: "WeChat",
        platform: "wechat",
        senderLabel: rawSender,
        summary: "Sync release status at 10am",
      },
    })
    expect(mapped).not.toBeNull()

    const { container } = render(<MutedSystemEventRow event={mapped!} />)
    const row = container.querySelector('[data-private-system-event="im"]')
    const summaryEl = row?.querySelector(".truncate")
    expect(summaryEl?.textContent).toBe("o9cq80…a1b2: Sync release status at 10am")
    expect(summaryEl?.textContent).not.toContain("@im.wechat")
    expect(summaryEl?.getAttribute("title")).toBe(`${rawSender}: Sync release status at 10am`)
  })

  it("maps work-thread owner action system events with distinct icons and clickable channel ref pills", () => {
    const sent = mutedSystemEventFromMessage({
      id: "wt-sys-1",
      authorName: "gus",
      content: "Sent message to /Alook#5620/general#42",
      createdAt: "2026-12-16T06:00:00.000Z",
    })
    const acked = mutedSystemEventFromMessage({
      id: "wt-sys-2",
      authorName: "gus",
      content: "Marked /Alook#5620/general#42 read",
      createdAt: "2026-12-16T06:01:00.000Z",
    })
    const reacted = mutedSystemEventFromMessage({
      id: "wt-sys-3",
      authorName: "gus",
      content: "Added 👍 to /Alook#5620/general#42",
      createdAt: "2026-12-16T06:02:00.000Z",
    })
    const updatedDoc = mutedSystemEventFromMessage({
      id: "wt-sys-4",
      authorName: "gus",
      content: 'Updated Doc "Launch Spec"',
      createdAt: "2026-12-16T06:03:00.000Z",
    })

    const removedUserNamedMark = mutedSystemEventFromMessage({
      id: "wt-sys-7",
      authorName: "gus",
      content: "Removed mark from the group",
      createdAt: "2026-12-16T06:06:00.000Z",
    })
    const removedPropertyEmoji = mutedSystemEventFromMessage({
      id: "wt-sys-8",
      authorName: "gus",
      content: "Removed 👍 on /Alook#5620/general#42",
      createdAt: "2026-12-16T06:07:00.000Z",
    })

    expect(sent.systemIcon).toBe("message")
    expect(acked.systemIcon).toBe("check")
    expect(reacted.systemIcon).toBe("check")
    expect(updatedDoc.systemIcon).toBe("pencil")
    expect(removedUserNamedMark.systemIcon).toBe("user-minus")
    expect(removedPropertyEmoji.systemIcon).toBe("check")

    const sentGroup = mutedSystemEventFromMessage({
      id: "wt-sys-5",
      authorName: "gus",
      content: "Sent message to /.group/ab12cd34#5",
      createdAt: "2026-12-16T06:04:00.000Z",
    })
    const sentDm = mutedSystemEventFromMessage({
      id: "wt-sys-6",
      authorName: "gus",
      content: "Sent message to /.dm/alice#1234#18",
      createdAt: "2026-12-16T06:05:00.000Z",
    })
    const queryClient = new QueryClient()
    const { container } = render(
      <CommunityTestProvider client={queryClient}>
        <MutedSystemEventRow event={sent} />
        <MutedSystemEventRow event={acked} />
        <MutedSystemEventRow event={sentGroup} />
        <MutedSystemEventRow event={sentDm} />
      </CommunityTestProvider>,
    )
    const rows = container.querySelectorAll('[data-private-system-event="system"]')
    expect(rows).toHaveLength(4)
    expect(rows[0]?.textContent).toContain("Sent message to")
    expect(rows[0]?.querySelector('[data-canonical-text="/Alook#5620/general#42"]')).not.toBeNull()
    expect(rows[1]?.textContent).toContain("Marked")
    expect(rows[1]?.querySelector('[data-canonical-text="/Alook#5620/general#42"]')).not.toBeNull()
    expect(rows[2]?.querySelector('[data-canonical-text="/.group/ab12cd34#5"]')).not.toBeNull()
    expect(rows[3]?.textContent).toContain("/.dm/alice#1234#18")
  })

  it("renders bot third-party DM logs with full-color AlookLogoMark, clickable MentionPill, readOnly guard, and burst folding", () => {
    const onOpenProfile = vi.fn()
    const dmMsg = {
      id: "dm-log-1",
      seq: 3,
      type: "system" as const,
      authorId: "bot-alli",
      authorName: "Alli",
      content: "Sent DM to @Evan You#6524: Need a quick UI check",
      createdAt: "2026-12-17T04:39:00.000Z",
      grouped: false,
    }
    const queryClient = new QueryClient()
    const { container, rerender } = render(
      <CommunityTestProvider client={queryClient}>
        <Message m={dmMsg} onOpenProfile={onOpenProfile} />
      </CommunityTestProvider>,
    )

    const alookProvider = container.querySelector('[data-private-event-provider="alook"]')
    expect(alookProvider).not.toBeNull()
    expect(alookProvider?.className).not.toContain("grayscale")
    expect(alookProvider?.querySelector('[data-alook-mark="true"]')).not.toBeNull()

    const pill = container.querySelector('button[data-slot="mention-pill"]')
    expect(pill).not.toBeNull()
    expect(pill?.textContent).toBe("@Evan You")
    expect(pill?.getAttribute("data-canonical-text")).toBe("@Evan You#6524")

    fireEvent.click(pill!)
    expect(onOpenProfile).toHaveBeenCalledTimes(1)
    expect(onOpenProfile).toHaveBeenCalledWith("Evan You", expect.anything(), "6524")

    rerender(
      <CommunityTestProvider client={queryClient}>
        <Message m={dmMsg} onOpenProfile={onOpenProfile} readOnly />
      </CommunityTestProvider>,
    )
    expect(container.querySelector('button[data-slot="mention-pill"]')).toBeNull()
    expect(container.querySelector('span[data-slot="mention-pill"]')?.textContent).toBe("@Evan You")

    const burst: Msg[] = [1, 2, 3, 4].map((seq) => ({
      id: `dm-burst-${seq}`,
      seq,
      type: "system",
      authorId: "bot-alli",
      authorName: "Alli",
      content: `Received DM from @Peggy#3021: Update ${seq}`,
      createdAt: `2026-12-17T04:4${seq}:00.000Z`,
    }))
    const flat = flattenMessageItems(burst, undefined, false, false, false, "owner-1")
    const fold = flat.find((item) => item.kind === "private_event_fold")
    expect(fold?.kind).toBe("private_event_fold")
    if (fold?.kind === "private_event_fold") {
      expect(fold.count).toBe(2)
    }
  })

  it("renders clickable bot_memory_updated system messages with Editorial Rail inline expand, omitted timestamp, wrap-anywhere, and PII-hidden state", () => {
    const queryClient = new QueryClient()
    const makeMemMsg = (id: string, update: NonNullable<Msg["botMemoryUpdate"]>): Msg => ({
      id,
      seq: 1,
      type: "chat",
      authorId: "bot-elwira",
      authorName: "Elwira",
      content: "Updated memory",
      createdAt: "2026-12-19T08:30:00.000Z",
      botMemoryUpdate: update,
    })

    const normalMsg = makeMemMsg("mem-sys-1", {
      kind: "bot_memory_updated",
      version: 1,
      botId: "bot-elwira",
      eventId: "ev-mem-1",
      occurredAt: "2026-12-19T08:30:00.000Z",
      memoryChanged: true,
      addedLines: 1,
      removedLines: 1,
      sections: [{
        section: "Red Lines",
        changes: [
          { op: "removed", text: "- **Old *rule***: legacy behavior" },
          { op: "added", text: "- **UI review first**: check `/workspace/alook/very/long/path/without/spaces.ts` before tests." },
        ],
      }],
      experiences: [{ path: "experiences/validation-and-ci-gates.md", op: "modified" }],
    })

    const { container, unmount } = render(
      <CommunityTestProvider client={queryClient}>
        <Message m={{ ...normalMsg, grouped: false }} />
      </CommunityTestProvider>,
    )

    const row = container.querySelector('[data-private-system-event="memory"]')
    const trigger = container.querySelector('button[data-slot="memory-update-trigger"]') as HTMLButtonElement | null
    expect(trigger).not.toBeNull()
    expect(trigger?.getAttribute("aria-expanded")).toBe("false")
    expect(trigger?.getAttribute("title")).toBeNull()
    expect(row?.getAttribute("data-memory-update-expanded")).toBeNull()
    expect(container.querySelector("time")).toBeNull()
    expect(trigger?.textContent).toBe("Elwira updated memory")
    const avatarWrap = trigger?.querySelector('[data-slot="memory-update-avatar"]')
    expect(avatarWrap).not.toBeNull()
    expect(avatarWrap?.getAttribute("aria-hidden")).toBe("true")
    expect(container.querySelector('[data-slot="memory-update-editorial-rail"]')).toBeNull()

    fireEvent.click(trigger!)
    expect(trigger?.getAttribute("aria-expanded")).toBe("true")
    expect(row?.getAttribute("data-memory-update-expanded")).toBe("true")
    expect(container.querySelector("time")).toBeNull()
    const rail = container.querySelector('[data-slot="memory-update-editorial-rail"]')
    expect(rail?.className).toContain("ml-[7.5px]")
    expect(rail?.textContent).toContain("Red Lines")
    expect(rail?.textContent).toContain("Old *rule*")
    expect(rail?.textContent).not.toContain("**Old")
    expect(rail?.textContent).toContain("UI review first")
    expect(rail?.textContent).not.toContain("**UI review first**")
    expect(rail?.textContent).toContain("Validation and CI Gates")
    expect(rail?.textContent).not.toContain("validation-and-ci-gates.md")
    expect(rail?.textContent).toContain("updated")
    const addedLi = rail?.querySelector('li[data-memory-change-op="added"]')
    const removedLi = rail?.querySelector('li[data-memory-change-op="removed"]')
    expect(addedLi?.className).toContain("items-start")
    expect(addedLi?.className).not.toContain("items-baseline")
    expect(removedLi?.className).toContain("items-start")
    expect(removedLi?.className).not.toContain("items-baseline")
    const addedLineText = addedLi?.querySelector("span:last-child")
    const removedLineText = removedLi?.querySelector("span:last-child")
    expect(addedLineText?.className).toContain("line-clamp-2")
    expect(addedLineText?.className).toContain("wrap-anywhere")
    expect(addedLineText?.className).toContain("[&_code]:wrap-anywhere")
    expect(addedLineText?.getAttribute("title")).toBe("UI review first: check /workspace/alook/very/long/path/without/spaces.ts before tests.")
    expect(removedLineText?.className).toContain("line-clamp-2")
    expect(removedLineText?.className).toContain("wrap-anywhere")
    expect(removedLineText?.getAttribute("title")).toBe("Old *rule*: legacy behavior")
    unmount()

    // defaultExpandMemoryUpdate=true expands on mount, respects manual collapse/re-expand, and reacts to prop flips before manual click.
    const defaultExpandedRender = render(
      <CommunityTestProvider client={queryClient}>
        <Message m={{ ...normalMsg, grouped: false }} defaultExpandMemoryUpdate />
      </CommunityTestProvider>,
    )
    const expRow = defaultExpandedRender.container.querySelector('[data-private-system-event="memory"]')
    const expTrigger = defaultExpandedRender.container.querySelector('button[data-slot="memory-update-trigger"]') as HTMLButtonElement
    expect(expRow?.getAttribute("data-memory-update-expanded")).toBe("true")
    expect(expTrigger.getAttribute("aria-expanded")).toBe("true")
    expect(defaultExpandedRender.container.querySelector('[data-slot="memory-update-editorial-rail"]')).not.toBeNull()

    defaultExpandedRender.rerender(
      <CommunityTestProvider client={queryClient}>
        <Message m={{ ...normalMsg, grouped: false }} defaultExpandMemoryUpdate={false} />
      </CommunityTestProvider>,
    )
    expect(expRow?.getAttribute("data-memory-update-expanded")).toBeNull()
    expect(expTrigger.getAttribute("aria-expanded")).toBe("false")
    expect(defaultExpandedRender.container.querySelector('[data-slot="memory-update-editorial-rail"]')).toBeNull()

    defaultExpandedRender.rerender(
      <CommunityTestProvider client={queryClient}>
        <Message m={{ ...normalMsg, grouped: false }} defaultExpandMemoryUpdate />
      </CommunityTestProvider>,
    )
    expect(expRow?.getAttribute("data-memory-update-expanded")).toBe("true")

    fireEvent.click(expTrigger)
    expect(expRow?.getAttribute("data-memory-update-expanded")).toBeNull()
    expect(expTrigger.getAttribute("aria-expanded")).toBe("false")
    expect(defaultExpandedRender.container.querySelector('[data-slot="memory-update-editorial-rail"]')).toBeNull()

    fireEvent.click(expTrigger)
    expect(expRow?.getAttribute("data-memory-update-expanded")).toBe("true")
    expect(expTrigger.getAttribute("aria-expanded")).toBe("true")
    expect(defaultExpandedRender.container.querySelector('[data-slot="memory-update-editorial-rail"]')).not.toBeNull()
    defaultExpandedRender.unmount()

    // PII-hidden + Inbox hideAuthorName + truncated without sections fallback.
    const piiMsg = makeMemMsg("mem-sys-2", {
      kind: "bot_memory_updated",
      version: 1,
      botId: "bot-elwira",
      eventId: "ev-mem-2",
      occurredAt: "2026-12-19T08:35:00.000Z",
      memoryChanged: true,
      addedLines: 2,
      removedLines: 0,
      piiFiltered: true,
      experiences: [{ path: "experiences/owner-preferences.md", op: "added" }],
    })
    const piiRender = render(
      <CommunityTestProvider client={queryClient}>
        <Message m={{ ...piiMsg, grouped: false }} hideAuthorName />
      </CommunityTestProvider>,
    )
    const piiTrigger = piiRender.container.querySelector('button[data-slot="memory-update-trigger"]') as HTMLButtonElement
    // Even in 1:1 DM Inbox cards (hideAuthorName=true), memoryUpdate rows keep the bot avatar + actor name.
    expect(piiTrigger.textContent).toBe("Elwira updated memory")
    expect(piiTrigger.querySelector('[data-slot="memory-update-avatar"]')?.getAttribute("aria-hidden")).toBe("true")
    fireEvent.click(piiTrigger)
    expect(piiRender.container.querySelector('[data-slot="memory-update-editorial-rail"]')?.className).toContain("ml-[7.5px]")
    const piiBox = piiRender.container.querySelector('[data-slot="memory-update-pii-hidden"]')
    expect(piiBox?.textContent).toContain("Details hidden by privacy filter")
    expect(piiBox?.textContent).toContain("Memory · 2 added")
    expect(piiBox?.textContent).not.toContain("memory.md")
    expect(piiRender.container.textContent).toContain("Owner Preferences")
    expect(piiRender.container.textContent).not.toContain("owner-preferences.md")
    piiRender.unmount()

    // Legacy memoryChanged=false row renders `<BotName> updated notes` with explicit authorAvatar/avatarSeed fallback when actorId is absent.
    const notesOnlyMsg: Msg & { avatarSeed?: string } = {
      id: "mem-sys-notes",
      seq: 2,
      type: "chat",
      authorName: "Claudette",
      authorAvatar: "avatar:beam:Claudette",
      avatarSeed: "seed-claudette",
      content: "Updated notes",
      createdAt: "2026-12-19T08:38:00.000Z",
      botMemoryUpdate: {
        kind: "bot_memory_updated",
        version: 1,
        botId: "bot-claudette",
        eventId: "ev-mem-notes",
        occurredAt: "2026-12-19T08:38:00.000Z",
        memoryChanged: false,
        addedLines: 0,
        removedLines: 0,
        experiences: [{ path: "experiences/pr-delivery-and-release.md", op: "modified" }],
      },
    }
    const notesRender = render(
      <CommunityTestProvider client={queryClient}>
        <Message m={{ ...notesOnlyMsg, grouped: false }} hideAuthorName />
      </CommunityTestProvider>,
    )
    const notesTrigger = notesRender.container.querySelector('button[data-slot="memory-update-trigger"]') as HTMLButtonElement
    expect(notesTrigger.textContent).toBe("Claudette updated notes")
    expect(notesTrigger.querySelector('[data-slot="memory-update-avatar"] [data-avatar-kind="beam"]')).not.toBeNull()
    notesRender.unmount()

    // Actor-less fallback renders leading Brain icon, capitalized "Updated memory", and 14px-centered ml-[6.5px] rail.
    const anonymousMsg: Msg = {
      id: "mem-sys-anon",
      seq: 3,
      type: "chat",
      authorName: "",
      content: "Updated memory",
      createdAt: "2026-12-19T08:39:00.000Z",
      botMemoryUpdate: {
        kind: "bot_memory_updated",
        version: 1,
        botId: "bot-unknown",
        eventId: "ev-mem-anon",
        occurredAt: "2026-12-19T08:39:00.000Z",
        memoryChanged: true,
        addedLines: 0,
        removedLines: 0,
      },
    }
    const anonRender = render(
      <CommunityTestProvider client={queryClient}>
        <Message m={{ ...anonymousMsg, grouped: false }} />
      </CommunityTestProvider>,
    )
    const anonTrigger = anonRender.container.querySelector('button[data-slot="memory-update-trigger"]') as HTMLButtonElement
    expect(anonTrigger.textContent).toBe("Updated memory")
    expect(anonTrigger.querySelector('[data-slot="memory-update-avatar"]')).toBeNull()
    expect(anonTrigger.querySelector("svg")).not.toBeNull()
    fireEvent.click(anonTrigger)
    expect(anonRender.container.querySelector('[data-slot="memory-update-editorial-rail"]')?.className).toContain("ml-[6.5px]")
    anonRender.unmount()

    const truncatedOnly = makeMemMsg("mem-sys-3", {
      kind: "bot_memory_updated",
      version: 1,
      botId: "bot-elwira",
      eventId: "ev-mem-3",
      occurredAt: "2026-12-19T08:40:00.000Z",
      memoryChanged: true,
      addedLines: 10,
      removedLines: 0,
      truncated: true,
    })
    const truncRender = render(
      <CommunityTestProvider client={queryClient}>
        <Message m={{ ...truncatedOnly, grouped: false }} />
      </CommunityTestProvider>,
    )
    fireEvent.click(truncRender.container.querySelector('button[data-slot="memory-update-trigger"]') as HTMLButtonElement)
    expect(truncRender.container.textContent).toContain("Earlier lines shown; remaining changes were truncated.")
  })

  it("renders Mute notifications only when expanded with onOpenNotificationSettings and stops propagation", () => {
    const queryClient = new QueryClient()
    const memMsg: Msg = {
      id: "mem-mute-btn-1",
      seq: 10,
      type: "chat",
      authorId: "bot-elwira",
      authorName: "Elwira",
      content: "Updated memory",
      createdAt: "2026-12-29T08:40:00.000Z",
      botMemoryUpdate: {
        kind: "bot_memory_updated",
        version: 1,
        botId: "bot-elwira",
        eventId: "ev-mem-mute-1",
        occurredAt: "2026-12-29T08:40:00.000Z",
        memoryChanged: true,
        addedLines: 1,
        removedLines: 0,
        sections: [{ section: "Rules", changes: [{ op: "added", text: "- Keep mute in Inbox only." }] }],
      },
    }

    // Regular DM message without onOpenNotificationSettings never shows Mute notifications.
    const dmRender = render(
      <CommunityTestProvider client={queryClient}>
        <Message m={{ ...memMsg, grouped: false }} defaultExpandMemoryUpdate />
      </CommunityTestProvider>,
    )
    expect(dmRender.container.querySelector('[data-slot="memory-update-editorial-rail"]')).not.toBeNull()
    expect(dmRender.container.querySelector('[data-slot="memory-update-mute-button"]')).toBeNull()
    dmRender.unmount()

    // With onOpenNotificationSettings, button is hidden while collapsed, shown when expanded, and stops propagation.
    const onOpenNotificationSettings = vi.fn()
    const onParentClick = vi.fn()
    const inboxRender = render(
      <CommunityTestProvider client={queryClient}>
        <div onClick={onParentClick}>
          <Message
            m={{ ...memMsg, grouped: false }}
            onOpenNotificationSettings={onOpenNotificationSettings}
          />
        </div>
      </CommunityTestProvider>,
    )
    const trigger = inboxRender.container.querySelector(
      'button[data-slot="memory-update-trigger"]',
    ) as HTMLButtonElement
    expect(inboxRender.container.querySelector('[data-slot="memory-update-mute-button"]')).toBeNull()

    fireEvent.click(trigger)
    const muteButton = inboxRender.container.querySelector(
      'button[data-slot="memory-update-mute-button"]',
    ) as HTMLButtonElement | null
    expect(muteButton).not.toBeNull()
    expect(muteButton?.textContent).toBe("Mute")

    onParentClick.mockClear()
    fireEvent.click(muteButton!)
    expect(onOpenNotificationSettings).toHaveBeenCalledOnce()
    expect(onParentClick).not.toHaveBeenCalled()
    expect(inboxRender.container.querySelector('[data-slot="memory-update-editorial-rail"]')).not.toBeNull()

    fireEvent.click(trigger)
    expect(inboxRender.container.querySelector('[data-slot="memory-update-mute-button"]')).toBeNull()
  })

  it("omits 'earlier' qualifier in MutedSystemEventFoldRow when collapseAll is true", () => {
    const collapsedTail = render(<MutedSystemEventFoldRow count={5} expanded={false} collapseAll />)
    expect(collapsedTail.getByRole("button").textContent).toBe("5 events")
    collapsedTail.unmount()

    const expandedTail = render(<MutedSystemEventFoldRow count={5} expanded collapseAll />)
    expect(expandedTail.getByRole("button").textContent).toBe("Hide 5 events")
    expandedTail.unmount()

    const historical = render(<MutedSystemEventFoldRow count={5} expanded={false} />)
    expect(historical.getByRole("button").textContent).toBe("5 earlier events")
    historical.unmount()

    const singleCollapsedTail = render(<MutedSystemEventFoldRow count={1} expanded={false} collapseAll />)
    expect(singleCollapsedTail.getByRole("button").textContent).toBe("1 event")
    singleCollapsedTail.unmount()

    const singleExpandedTail = render(<MutedSystemEventFoldRow count={1} expanded collapseAll />)
    expect(singleExpandedTail.getByRole("button").textContent).toBe("Hide 1 event")
    singleExpandedTail.unmount()

    const singleHistorical = render(<MutedSystemEventFoldRow count={1} expanded={false} />)
    expect(singleHistorical.getByRole("button").textContent).toBe("1 earlier event")
    singleHistorical.unmount()

    const singleExpandedHistorical = render(<MutedSystemEventFoldRow count={1} expanded />)
    expect(singleExpandedHistorical.getByRole("button").textContent).toBe("Hide 1 earlier event")
    singleExpandedHistorical.unmount()

    try {
      setLocale("zh-CN", { reload: false })
      const localized = render(<MutedSystemEventFoldRow count={1} expanded={false} collapseAll />)
      expect(localized.getByRole("button").textContent).toBe(m.community_messages_fold_event_show_one())
      localized.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
