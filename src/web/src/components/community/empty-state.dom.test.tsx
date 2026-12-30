import { fireEvent, render } from "@testing-library/react"
import { installMatchMediaMock } from "@/test/react-dom-harness"
import { Hash } from "@/components/icons/lucide"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { Kbd } from "@/components/ui/kbd"
import { ViewRecovery } from "@/lib/view-recovery"
import { EmptyState } from "./empty-state"
import { ScheduleEmptyCatalog } from "./schedule/schedule-empty-catalog"
import { ScheduleAgendaInlineSkeleton } from "./schedule/schedule-skeleton"

beforeAll(() => {
  installMatchMediaMock(false)
})

describe("EmptyState", () => {
  it("renders default layout with decorative icon and optional description", () => {
    const view = render(
      <EmptyState
        icon={Hash}
        label="Nothing new"
        description="Mentions and replies appear here."
      />,
    )
    const root = view.container.querySelector("[data-slot='empty-state']")
    expect(root).not.toBeNull()
    expect(root?.hasAttribute("data-compact")).toBe(false)
    expect(view.getByText("Nothing new")).toBeInTheDocument()
    expect(view.getByText("Mentions and replies appear here.")).toBeInTheDocument()
    expect(view.container.querySelector("svg")).toHaveAttribute("aria-hidden", "true")
    expect(view.container.querySelector("[data-slot='empty-state-action']")).toBeNull()
  })

  it("renders optional action slot and compact variant without breaking defaults", () => {
    const view = render(
      <EmptyState
        icon={Hash}
        label="No channels yet"
        description="Create a channel to get started."
        compact
        action={<button type="button">Create channel</button>}
      />,
    )
    const root = view.container.querySelector("[data-slot='empty-state']")
    expect(root).toHaveAttribute("data-compact", "")
    expect(view.container.querySelector("[data-slot='empty-state-icon']")).not.toBeNull()
    expect(view.container.querySelector("[data-slot='empty-state-action']")).not.toBeNull()
    expect(view.getByRole("button", { name: "Create channel" })).toBeInTheDocument()
  })

  it("exposes empty-state-icon keycap slots on standalone ScheduleEmptyCatalog and ViewRecovery, and keeps standalone Kbd pressable", () => {
    const schedule = render(
      <ScheduleEmptyCatalog
        bots={[{ id: "bot-1", name: "Helper", handle: "@helper#1001", kind: "bot" }]}
        selectedBot={null}
        onAskBot={vi.fn()}
      />,
    )
    expect(schedule.container.querySelector("[data-slot='schedule-empty-catalog'] [data-slot='empty-state-icon']")).not.toBeNull()

    const recovery = render(<ViewRecovery retry={vi.fn()} />)
    expect(recovery.container.querySelector("[data-slot='community-chunk-load-error'] [data-slot='empty-state-icon']")).not.toBeNull()

    const kbd = render(<Kbd>⌘K</Kbd>)
    const kbdEl = kbd.container.querySelector("[data-slot='kbd']")
    expect(kbdEl).not.toBeNull()
    const tokens = (kbdEl?.getAttribute("class") ?? "").split(/\s+/)
    expect(tokens).not.toContain("pointer-events-none")
    expect(tokens).toContain("in-data-[slot=tooltip-content]:pointer-events-none")
  })

  it("separates ScheduleEmptyCatalog bot picker and ScheduleAgendaInlineSkeleton rows without divider lines", () => {
    const catalog = render(
      <ScheduleEmptyCatalog
        bots={[
          { id: "bot-1", name: "Helper", handle: "@helper#1001", kind: "bot" },
          { id: "bot-2", name: "Reviewer", handle: "@reviewer#1002", kind: "bot" },
        ]}
        selectedBot={null}
        onAskBot={vi.fn()}
      />,
    )
    const firstTemplate = catalog.container.querySelector<HTMLButtonElement>(
      "[data-slot='schedule-empty-catalog'] button",
    )!
    fireEvent.click(firstTemplate)
    const picker = catalog.getByText("Choose bot:").parentElement!
    expect(picker).toHaveClass("bg-muted/35")
    expect(picker.className).not.toMatch(/\bborder-t\b/)

    const skeleton = render(<ScheduleAgendaInlineSkeleton />)
    const skeletonRoot = skeleton.container.querySelector<HTMLElement>("[data-schedule-inline-skeleton='agenda']")!
    expect(skeletonRoot).toHaveClass("gap-2")
    expect(skeletonRoot.className).not.toMatch(/\bdivide-y\b/)
  })
})
