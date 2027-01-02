import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { MachineRefreshDialog, MachineUpdateDialog } from "./machine-refresh-dialog"

const machine = { id: "machine", hostname: "Studio Mac", displayName: "Work computer" } as MachineSummary

describe("Machine Refresh confirmation", () => {
  it("can cancel without restarting the machine", () => {
    const onConfirm = vi.fn()
    const onOpenChange = vi.fn()
    const view = render(<MachineRefreshDialog machine={machine} onOpenChange={onOpenChange} onConfirm={onConfirm} />)
    expect(view.getByRole("alertdialog")).toHaveTextContent("detect new agents or sign-in changes")
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onOpenChange.mock.calls[0][0]).toBe(false)
  })

  it("confirms the selected machine after explaining the running-bot interruption", () => {
    const onConfirm = vi.fn()
    const view = render(<MachineRefreshDialog machine={machine} onOpenChange={() => {}} onConfirm={onConfirm} />)
    expect(view.getByRole("alertdialog")).toHaveTextContent("Restart Work computer?")
    expect(view.getByRole("alertdialog")).toHaveTextContent("Bots reconnect automatically.")
    fireEvent.click(view.getByRole("button", { name: "Restart" }))
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(machine)
  })

  it("renders MachineUpdateDialog and invokes onConfirm for the target machine", () => {
    const onConfirm = vi.fn()
    const view = render(<MachineUpdateDialog machine={machine} onOpenChange={() => {}} onConfirm={onConfirm} />)
    expect(view.getByRole("alertdialog")).toHaveTextContent("Work computer")
    fireEvent.click(view.getByTestId("machine-update-confirm"))
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(machine)
  })
})
