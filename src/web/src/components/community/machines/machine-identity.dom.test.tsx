import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { MachineRenameDialog } from "./machine-identity"

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }))

const machine: MachineSummary = {
  id: "m1", hostname: "MOHANKUMAR", displayName: "MOHANKUMAR", nickname: "billing-api", description: null,
  workingDirectory: "/home/me/billing-api", platform: "linux", arch: "x64", osRelease: "6", daemonVersion: "0.1.78",
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
}

describe("MachineRenameDialog", () => {
  it("prefills the identity and saves a trimmed patch", async () => {
    const onSave = vi.fn()
    render(<MachineRenameDialog machine={machine} saving={false} onOpenChange={() => {}} onSave={onSave} />)
    const nickname = await screen.findByLabelText("Nickname")
    expect(nickname).toHaveValue("billing-api")
    expect(screen.getByText("/home/me/billing-api")).toBeInTheDocument()

    fireEvent.change(nickname, { target: { value: "  Billing box " } })
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Runs the billing bots" } })
    fireEvent.click(screen.getByRole("button", { name: "Save machine" }))

    expect(onSave).toHaveBeenCalledWith(machine, { nickname: "Billing box", description: "Runs the billing bots" })
  })

  it("clears an emptied nickname back to the hostname", async () => {
    const onSave = vi.fn()
    render(<MachineRenameDialog machine={machine} saving={false} onOpenChange={() => {}} onSave={onSave} />)
    fireEvent.change(await screen.findByLabelText("Nickname"), { target: { value: "   " } })
    fireEvent.click(screen.getByRole("button", { name: "Save machine" }))
    expect(onSave).toHaveBeenCalledWith(machine, { nickname: null, description: null })
  })

  it("disables saving while a field is over its limit", async () => {
    const onSave = vi.fn()
    render(<MachineRenameDialog machine={machine} saving={false} onOpenChange={() => {}} onSave={onSave} />)
    fireEvent.change(await screen.findByLabelText("Nickname"), { target: { value: "n".repeat(41) } })
    const save = screen.getByRole("button", { name: "Save machine" })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(onSave).not.toHaveBeenCalled()
  })
})
