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
    content: "Calendar · Product Review starts in 15m",
    createdAt: "2026-11-30T05:45:00.000Z",
    grouped: false,
    privateEvent: {
      kind: PRIVATE_EVENT_EMBED_KIND,
      eventKind: "calendar",
      source: "Calendar",
      summary: "Product Review starts in 15m",
    },
    ...overrides,
  }
}

describe("MutedSystemEventRow and MutedSystemEventFoldRow", () => {
  it("renders a muted, spine-aligned, non-interactive row for private system events", () => {
    const { container } = render(
      <Message m={privateEventMsg()} onReply={vi.fn()} onReact={vi.fn()} onOpenThread={vi.fn()} />,
    )

    const row = container.querySelector('[data-private-system-event="calendar"]')
    expect(row).not.toBeNull()
    expect(row?.textContent).toContain("Calendar")
    expect(row?.textContent).toContain("Product Review starts in 15m")
    expect(row?.querySelector("a")).toBeNull()
    expect(row?.querySelector("button")).toBeNull()
    expect(row?.querySelector(".w-10")).not.toBeNull()
  })

  it("matches compact avatar gutter width and falls back gracefully when embed is absent", () => {
    const { container } = render(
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

    const row = container.querySelector('[data-private-system-event="system"]')
    expect(row).not.toBeNull()
    expect(row?.querySelector(".w-8")).not.toBeNull()
    expect(row?.textContent).toContain("Webhook · Generic event received")
  })

  it("toggles collapsed/expanded burst state in place without navigation", () => {
    const onToggle = vi.fn()
    const { rerender } = render(
      <MutedSystemEventFoldRow
        count={3}
        firstAt="2026-11-30T02:00:00.000Z"
        lastAt="2026-11-30T04:04:00.000Z"
        expanded={false}
        onToggle={onToggle}
      />,
    )

    const button = screen.getByRole("button", { name: /3 earlier private events/i })
    expect(button.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(button)
    expect(onToggle).toHaveBeenCalledTimes(1)

    rerender(
      <MutedSystemEventFoldRow
        count={3}
        firstAt="2026-11-30T02:00:00.000Z"
        lastAt="2026-11-30T04:04:00.000Z"
        expanded={true}
        onToggle={onToggle}
      />,
    )
    const hideBtn = screen.getByRole("button", { name: /Hide 3 earlier private events/i })
    expect(hideBtn.getAttribute("aria-expanded")).toBe("true")
  })
})
