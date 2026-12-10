import { beforeAll, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { MutedSystemEventFoldRow, MutedSystemEventRow } from "./muted-system-event"
import { mutedSystemEventFromMessage, privateEventFromAuditEvent, type PrivateEventItem } from "@/lib/community/private-events"

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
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
})
