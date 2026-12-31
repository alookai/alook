import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MachineDeleteDialog } from "./machine-delete-dialog"

afterEach(cleanup)

describe("MachineDeleteDialog", () => {
  it("renders tonal Figure-Ground entity rows when bots block machine deletion", () => {
    const onManageBots = vi.fn()
    const onDelete = vi.fn()
    render(
      <MachineDeleteDialog
        open
        hostname="studio-box"
        blockedBots={[
          { id: "bot-1", name: "Builder Bot", avatar: null },
          { id: "bot-2", name: "Ops Bot", avatar: "O" },
        ]}
        onOpenChange={() => {}}
        onManageBots={onManageBots}
        onDelete={onDelete}
      />,
    )

    const list = document.querySelector('[data-slot="machine-delete-blocked-bots"]')
    expect(list).not.toBeNull()
    const rows = list?.querySelectorAll("li") ?? []
    expect(rows).toHaveLength(2)
    expect(rows[0]?.className).toContain("bg-muted/50")
    expect(rows[0]?.textContent).toContain("Builder Bot")
    expect(rows[1]?.textContent).toContain("Ops Bot")

    fireEvent.click(screen.getByRole("button", { name: "Manage bots" }))
    expect(onManageBots).toHaveBeenCalledTimes(1)
    expect(onDelete).not.toHaveBeenCalled()
  })

  it("renders unblocked delete confirmation and triggers onDelete", () => {
    const onManageBots = vi.fn()
    const onDelete = vi.fn()
    render(
      <MachineDeleteDialog
        open
        hostname="studio-box"
        blockedBots={[]}
        onOpenChange={() => {}}
        onManageBots={onManageBots}
        onDelete={onDelete}
      />,
    )

    expect(document.querySelector('[data-slot="machine-delete-blocked-bots"]')).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Delete" }))
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(onManageBots).not.toHaveBeenCalled()
  })
})
