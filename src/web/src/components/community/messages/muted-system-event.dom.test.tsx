import { beforeAll, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { PRIVATE_EVENT_EMBED_KIND } from "@alook/shared"
import { Message } from "./message"
import { MutedSystemEventFoldRow } from "./muted-system-event"
import type { RenderMsg } from "@/lib/community/models/message"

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

function privateEventMsg(overrides: Partial<RenderMsg> = {}): RenderMsg {
  return {
    id: "pe-1",
    type: "system",
    systemKind: "private_event",
    authorId: "bot-1",
    content: "Sentry · TypeError in /api/ws-do (12 events)",
    createdAt: "2026-11-30T05:45:00.000Z",
    grouped: false,
    privateEvent: {
      kind: PRIVATE_EVENT_EMBED_KIND,
      eventKind: "webhook",
      source: "Sentry",
      summary: "TypeError in /api/ws-do (12 events)",
      provider: "sentry",
    },
    ...overrides,
  }
}

describe("MutedSystemEventRow and MutedSystemEventFoldRow", () => {
  it("renders a single-line, spine-aligned, non-interactive row with the real provider icon", () => {
    const { container } = render(
      <Message m={privateEventMsg()} onReply={vi.fn()} onReact={vi.fn()} onOpenThread={vi.fn()} />,
    )

    const row = container.querySelector('[data-private-system-event="webhook"]')
    expect(row).not.toBeNull()
    expect(row?.querySelector('[data-private-event-provider="sentry"]')).not.toBeNull()
    expect(row?.textContent).toContain("Sentry")
    expect(row?.textContent).toContain("TypeError in /api/ws-do (12 events)")
    expect(row?.querySelector(".truncate")).not.toBeNull()
    expect(row?.querySelector("a")).toBeNull()
    expect(row?.querySelector("button")).toBeNull()
    expect(row?.querySelector(".w-10")).not.toBeNull()
  })

  it("uses Schedule icon, matches compact gutter width, and falls back gracefully without embed", () => {
    const { container, rerender } = render(
      <Message
        m={privateEventMsg({
          id: "pe-schedule",
          content: "Schedule · Product review prep",
          privateEvent: {
            kind: PRIVATE_EVENT_EMBED_KIND,
            eventKind: "schedule",
            source: "Schedule",
            summary: "Product review prep",
          },
        })}
        avatarSize={32}
      />,
    )

    const schedRow = container.querySelector('[data-private-system-event="schedule"]')
    expect(schedRow).not.toBeNull()
    expect(schedRow?.querySelector(".w-8")).not.toBeNull()
    expect(schedRow?.querySelector('[data-private-event-provider]')).toBeNull()

    rerender(
      <Message
        m={privateEventMsg({
          id: "pe-fallback",
          privateEvent: undefined,
          embeds: undefined,
          content: "Webhook · Generic event received",
        })}
        avatarSize={32}
      />,
    )

    const fallbackRow = container.querySelector('[data-private-system-event="system"]')
    expect(fallbackRow).not.toBeNull()
    expect(fallbackRow?.textContent).toContain("Webhook · Generic event received")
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
    const hideBtn = screen.getByRole("button", { name: "Hide 3 earlier events" })
    expect(hideBtn.getAttribute("aria-expanded")).toBe("true")
  })
})
