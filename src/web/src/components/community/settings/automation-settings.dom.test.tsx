import React from "react"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { fireEvent, render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { AutomationPermissionSchema, RATE_LIMITS, type AutomationAccessCode } from "@alook/shared"
import { ApiError } from "@/lib/errors"
import { AutomationCodeForm, AutomationSettings } from "./automation-settings"

vi.mock("./automation-setup-prompt", () => ({ AutomationSetupPrompt: () => null }))

const fixture: AutomationAccessCode = { id: "code-1", name: "Build script", createdAt: "2026-01-01T00:00:00Z", expiresAt: "2030-01-01T00:00:00Z", permissions: [{ permission: "bot.create", limit: 12, period: "day" }] }
const state = vi.hoisted(() => ({ execute: vi.fn(), refetch: vi.fn(), data: { accessCodes: [] as AutomationAccessCode[] } as { accessCodes: AutomationAccessCode[] } | undefined, isError: false, isPending: false }))
vi.mock("@/hooks/community/use-automation", () => ({ useAutomation: () => ({ list: { data: state.data, isError: state.isError, isPending: state.isPending, refetch: state.refetch }, isCurrentRead: () => !state.isError && !state.isPending, execute: state.execute, pending: false }) }))
vi.mock("@/hooks/community/use-community-view-source", () => ({ useCommunityViewSource: () => ({ capture: () => Object.assign(() => {}, { signal: new AbortController().signal }) }) }))
beforeEach(() => {
  state.execute.mockReset(); state.refetch.mockReset(); state.data = { accessCodes: [] }; state.isError = false; state.isPending = false
})

describe("Automation form", () => {
  it("requires a permission and creates with 24h and independent default rates", async () => {
    const user = setupUser(), save = vi.fn().mockResolvedValue(undefined)
    render(<AutomationCodeForm pending={false} onCancel={() => {}} onSave={save} />)
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Deploy")
    for (const name of ["List machines", "List friends", "List servers and members"]) await user.click(screen.getByRole("switch", { name }))
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    expect(save).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent("at least one permission")
    await user.click(screen.getByRole("switch", { name: "Create bots" }))
    await user.click(screen.getByRole("switch", { name: "Create servers" }))
    await user.click(screen.getByRole("button", { name: "Request limits" }))
    await user.clear(screen.getByRole("spinbutton", { name: "Create bots request limit" }))
    await user.type(screen.getByRole("spinbutton", { name: "Create bots request limit" }), "5")
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    expect(save).toHaveBeenCalledWith({ name: "Deploy", expiresIn: "24h", permissions: [{ permission: "bot.create", limit: 5, period: "hour" }, { permission: "server.create", limit: 64, period: "hour" }] }, true)
  })
  it("groups all permissions and defaults only the three automation reads on", async () => {
    const user = setupUser(), save = vi.fn().mockResolvedValue(undefined)
    render(<AutomationCodeForm pending={false} onCancel={() => {}} onSave={save} />)
    expect(screen.getByRole("group", { name: /^View only \(Read\)$/ })).toBeInTheDocument()
    expect(screen.getByRole("group", { name: /^Take actions \(Write\)$/ })).toBeInTheDocument()
    expect(screen.getAllByRole("switch")).toHaveLength(AutomationPermissionSchema.options.length)
    for (const name of ["List machines", "List friends", "List servers and members"]) {
      expect(screen.getByRole("switch", { name })).toBeChecked()
    }
    for (const name of [
      "Create bots", "Create servers", "Invite friends to servers", "Send messages",
      "Full app access (read)", "Full app access (write)",
    ]) {
      expect(screen.getByRole("switch", { name })).not.toBeChecked()
    }
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Invitations")
    await user.click(screen.getByRole("switch", { name: "Invite friends to servers" }))
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    expect(save).toHaveBeenCalledWith({
      name: "Invitations",
      expiresIn: "24h",
      permissions: ["server.invite", "machine.read", "friend.read", "server.read"].map((permission) => ({
        permission,
        limit: 64,
        period: "hour",
      })),
    }, true)
  })
  it("allows all nine permissions including SDK scopes to be saved together", async () => {
    const user = setupUser(), save = vi.fn().mockResolvedValue(undefined)
    render(<AutomationCodeForm pending={false} onCancel={() => {}} onSave={save} />)
    await user.type(screen.getByRole("textbox", { name: "Name" }), "All actions")
    for (const name of [
      "Create bots", "Create servers", "Invite friends to servers", "Send messages",
      "Full app access (read)", "Full app access (write)",
    ]) {
      await user.click(screen.getByRole("switch", { name }))
    }
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    expect(save).toHaveBeenCalledWith({
      name: "All actions",
      expiresIn: "24h",
      permissions: [
        "bot.create",
        "server.create",
        "server.invite",
        "message.send",
        "sdk.write",
        "machine.read",
        "friend.read",
        "server.read",
        "sdk.read",
      ].map((permission) => ({ permission, limit: 64, period: "hour" })),
    }, true)
  })
  it("saves opt-in SDK read/write scopes and shows fixed platform rate limits in Advanced", async () => {
    const user = setupUser(), save = vi.fn().mockResolvedValue(undefined)
    render(<AutomationCodeForm pending={false} onCancel={() => {}} onSave={save} />)
    await user.type(screen.getByRole("textbox", { name: "Name" }), "SDK client")
    for (const name of ["List machines", "List friends", "List servers and members"]) {
      await user.click(screen.getByRole("switch", { name }))
    }
    await user.click(screen.getByRole("switch", { name: "Full app access (read)" }))
    await user.click(screen.getByRole("switch", { name: "Full app access (write)" }))
    await user.click(screen.getByRole("button", { name: "Request limits" }))
    const rateLimits = document.querySelector<HTMLElement>("#automation-rate-limits")
    expect(rateLimits).not.toBeNull()
    expect(rateLimits!).toHaveClass("@container")
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument()
    const fixedRead = screen.getByText(`Fixed ${RATE_LIMITS["sdk:read"].max}/min`)
    const fixedWrite = screen.getByText(`Fixed ${RATE_LIMITS["sdk:write"].max}/min`)
    expect(fixedRead).toBeInTheDocument()
    expect(fixedWrite).toBeInTheDocument()
    for (const fixedLabel of [fixedRead, fixedWrite]) {
      expect(fixedLabel.parentElement).toHaveClass("flex-col", "@md:flex-row")
      expect(fixedLabel.parentElement).not.toHaveClass("flex-wrap")
    }
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    expect(save).toHaveBeenCalledWith({
      name: "SDK client",
      expiresIn: "24h",
      permissions: [
        { permission: "sdk.write", limit: 64, period: "hour" },
        { permission: "sdk.read", limit: 64, period: "hour" },
      ],
    }, true)
  })
  it("disables SDK permissions when editing an onboarding access code", async () => {
    const user = setupUser(), save = vi.fn().mockResolvedValue(undefined)
    const onboardingCode: AutomationAccessCode = { ...fixture, purpose: "onboarding" }
    render(<AutomationCodeForm code={onboardingCode} pending={false} onCancel={() => {}} onSave={save} />)
    expect(screen.getByRole("switch", { name: "Full app access (read)" })).toHaveAttribute("aria-disabled", "true")
    expect(screen.getByRole("switch", { name: "Full app access (write)" })).toHaveAttribute("aria-disabled", "true")
    expect(screen.getAllByText("This setup code can't grant full app access — create a new access code instead.")).toHaveLength(2)
    await user.click(screen.getByRole("switch", { name: "Full app access (read)" }))
    await user.click(screen.getByRole("switch", { name: "Full app access (write)" }))
    expect(screen.getByRole("switch", { name: "Full app access (read)" })).not.toBeChecked()
    expect(screen.getByRole("switch", { name: "Full app access (write)" })).not.toBeChecked()
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled()
  })
  it("saves an opt-in send permission with its own limit", async () => {
    const user = setupUser(), save = vi.fn().mockResolvedValue(undefined)
    render(<AutomationCodeForm pending={false} onCancel={() => {}} onSave={save} />)
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Messages")
    for (const name of ["List machines", "List friends", "List servers and members"]) await user.click(screen.getByRole("switch", { name }))
    await user.click(screen.getByRole("switch", { name: "Send messages" }))
    await user.click(screen.getByRole("button", { name: "Request limits" }))
    await user.clear(screen.getByRole("spinbutton", { name: "Send messages request limit" }))
    await user.type(screen.getByRole("spinbutton", { name: "Send messages request limit" }), "9")
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    expect(save).toHaveBeenCalledWith({ name: "Messages", expiresIn: "24h", permissions: [{ permission: "message.send", limit: 9, period: "hour" }] }, true)
  })
  it("hides rates in Advanced without losing an edited limit when collapsed", async () => {
    const user = setupUser(), save = vi.fn().mockResolvedValue(undefined)
    render(<AutomationCodeForm code={fixture} pending={false} onCancel={() => {}} onSave={save} />)
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Advanced" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Request limits" })).toHaveAttribute("aria-expanded", "false")
    await user.click(screen.getByRole("button", { name: "Request limits" }))
    expect(document.querySelector("#automation-rate-limits > legend")).toHaveClass("sr-only")
    await user.clear(screen.getByRole("spinbutton"))
    await user.type(screen.getByRole("spinbutton"), "20")
    await user.click(screen.getByRole("button", { name: "Request limits" }))
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ permissions: [{ permission: "bot.create", limit: 20, period: "day" }] }), false)
  })
  it("opens Advanced to reveal invalid limits submitted after collapsing", async () => {
    const user = setupUser(), save = vi.fn()
    render(<AutomationCodeForm code={fixture} pending={false} onCancel={() => {}} onSave={save} />)
    await user.click(screen.getByRole("button", { name: "Request limits" }))
    await user.clear(screen.getByRole("spinbutton"))
    await user.type(screen.getByRole("spinbutton"), "0")
    await user.click(screen.getByRole("button", { name: "Request limits" }))
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(save).not.toHaveBeenCalled()
    expect(screen.getByRole("spinbutton")).toHaveValue(0)
    expect(screen.getByRole("alert")).toHaveTextContent("whole-number limit")
  })
  it("prepopulates edits, disables Save changes until modified, and preserves expiration unless a preset is selected", async () => {
    const user = setupUser(), save = vi.fn().mockResolvedValue(undefined)
    render(<AutomationCodeForm code={fixture} pending={false} onCancel={() => {}} onSave={save} />)
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "Request limits" }))
    const limitInput = screen.getByRole("spinbutton")
    expect(limitInput).toHaveValue(12)
    expect(limitInput.parentElement?.parentElement).toHaveClass("flex-col", "@md:flex-row")
    expect(limitInput.parentElement?.parentElement).not.toHaveClass("flex-wrap")
    expect(screen.getByRole("combobox", { name: "Expiration" })).toHaveTextContent("Keep current expiration")
    await user.clear(screen.getByRole("textbox", { name: "Name" }))
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Build script v2")
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled()
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Build script v2", permissions: fixture.permissions }), false)
    await user.clear(screen.getByRole("textbox", { name: "Name" }))
    await user.type(screen.getByRole("textbox", { name: "Name" }), fixture.name)
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled()
    await user.click(screen.getByRole("combobox", { name: "Expiration" }))
    await user.click(await screen.findByRole("option", { name: "7 days" }))
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled()
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ expiresIn: "7d" }), true)
  })
  it("omits a removed permission and preserves draft when save fails", async () => {
    const user = setupUser()
    const save = vi.fn().mockRejectedValue(new ApiError("Try again later", 429))
    render(<AutomationCodeForm code={fixture} pending={false} onCancel={() => {}} onSave={save} />)
    await user.click(screen.getByRole("switch", { name: "Create bots" }))
    await user.click(screen.getByRole("switch", { name: "Create servers" }))
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ permissions: [{ permission: "server.create", limit: 64, period: "hour" }] }), false)
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many requests. Try again shortly.")
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Build script")
  })
  it("uses native integer boundaries and disables controls during submit", async () => {
    const view = render(<AutomationCodeForm code={fixture} pending={false} onCancel={() => {}} onSave={vi.fn()} />)
    await setupUser().click(screen.getByRole("button", { name: "Request limits" }))
    view.rerender(<AutomationCodeForm code={fixture} pending onCancel={() => {}} onSave={vi.fn()} />)
    expect(screen.getByRole("spinbutton")).toHaveAttribute("max", "1536")
    expect(screen.getByRole("spinbutton")).toHaveAttribute("min", "1")
    expect(screen.getByRole("spinbutton")).toHaveAttribute("step", "1")
    expect(screen.getByRole("spinbutton")).toBeDisabled()
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled()
  })
})

describe("Automation settings", () => {
  it("shows SDK read/write badges and preserves their policies when editing", async () => {
    const sdkPolicies = [
      { permission: "sdk.read" as const, limit: 64, period: "hour" as const },
      { permission: "sdk.write" as const, limit: 64, period: "hour" as const },
    ]
    state.data = { accessCodes: [{ ...fixture, name: "SDK app", permissions: sdkPolicies }] }
    state.execute.mockResolvedValue(undefined)
    const user = setupUser()
    render(<AutomationSettings userId="owner" />)
    expect(screen.getByLabelText("Read: Full app access (read)")).toBeInTheDocument()
    expect(screen.getByLabelText("Write: Full app access (write)")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Edit SDK app" }))
    expect(screen.getByRole("switch", { name: "Full app access (read)" })).toBeChecked()
    expect(screen.getByRole("switch", { name: "Full app access (write)" })).toBeChecked()
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled()
    await user.type(screen.getByRole("textbox", { name: "Name" }), " v2")
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(state.execute).toHaveBeenCalledWith({
      kind: "update",
      id: fixture.id,
      data: {
        name: "SDK app v2",
        permissions: [
          { permission: "sdk.write", limit: 64, period: "hour" },
          { permission: "sdk.read", limit: 64, period: "hour" },
        ],
      },
    })
  })
  it("shows the send Write badge and preserves its policy when editing", async () => {
    const policy = { permission: "message.send" as const, limit: 9, period: "day" as const }
    state.data = { accessCodes: [{ ...fixture, permissions: [policy] }] }
    state.execute.mockResolvedValue(undefined)
    const user = setupUser()
    render(<AutomationSettings userId="owner" />)
    expect(screen.getByLabelText("Write: Send messages")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Edit Build script" }))
    expect(screen.getByRole("switch", { name: "Send messages" })).toBeChecked()
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "Request limits" }))
    expect(screen.getByRole("spinbutton", { name: "Send messages request limit" })).toHaveValue(9)
    await user.type(screen.getByRole("textbox", { name: "Name" }), " 2")
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(state.execute).toHaveBeenCalledWith({ kind: "update", id: fixture.id, data: { name: `${fixture.name} 2`, permissions: [policy] } })
  })
  it("shows loading and errors without a false empty state", async () => {
    state.data = undefined
    state.isPending = true
    const view = render(<AutomationSettings userId="owner" />)
    expect(screen.getByRole("status", { name: "Loading access codes" })).toBeInTheDocument()
    state.isPending = false; state.isError = true
    view.rerender(<AutomationSettings userId="owner" />)
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load access codes.")
    expect(screen.queryByText(/No access codes yet/)).not.toBeInTheDocument()
    await setupUser().click(screen.getByRole("button", { name: "Retry" }))
    expect(state.refetch).toHaveBeenCalledOnce()
  })
  it("retains known empty and populated display after refresh errors without enabling old row commands", async () => {
    state.isError = true
    const view = render(<AutomationSettings userId="owner" />)
    expect(screen.getByText("No access codes yet")).toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load access codes.")
    state.data = { accessCodes: [fixture] }
    view.rerender(<AutomationSettings userId="owner" />)
    expect(screen.getByText(fixture.name)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: `Edit ${fixture.name}` })).toBeDisabled()
    expect(screen.getByRole("button", { name: `Delete ${fixture.name}` })).toBeDisabled()
    await setupUser().click(screen.getByRole("button", { name: "Retry" }))
    expect(state.refetch).toHaveBeenCalledOnce()
  })
  it("shows the secret only after creation and clears it with Done", async () => {
    const user = setupUser()
    state.execute.mockImplementation(async (_command, created) => created?.({ accessCode: fixture, secret: "synthetic-secret-for-test" }))
    render(<AutomationSettings userId="owner" />)
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Test")
    await user.click(screen.getByRole("switch", { name: "Create bots" }))
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    expect(await screen.findByDisplayValue("synthetic-secret-for-test")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Done" }))
    expect(screen.getByRole("heading", { name: "Have you saved your access code?" })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.getByDisplayValue("synthetic-secret-for-test")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Done" }))
    await user.click(screen.getByRole("button", { name: "I've saved it" }))
    expect(screen.queryByDisplayValue("synthetic-secret-for-test")).not.toBeInTheDocument()
  })
  it("keeps the one-time code selectable when clipboard access fails", async () => {
    const user = setupUser()
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Clipboard denied"))
    state.execute.mockImplementation(async (_command, created) => created?.({ accessCode: fixture, secret: "synthetic-only-copy-test" }))
    render(<AutomationSettings userId="owner" />)
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Test")
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    await user.click(await screen.findByRole("button", { name: "Copy" }))
    expect(screen.getByRole("status")).toHaveTextContent("Copy failed. Select the code and copy it manually.")
    expect(screen.getByDisplayValue("synthetic-only-copy-test")).toHaveAttribute("readonly")
    copy.mockRestore()
  })
  it("selects the read-only access code input when focused", async () => {
    const user = setupUser()
    state.execute.mockImplementation(async (_command, created) =>
      created?.({ accessCode: fixture, secret: "synthetic-focus-select-test" }),
    )
    render(<AutomationSettings userId="owner" />)
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Focus test")
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    const secretInput = (await screen.findByDisplayValue("synthetic-focus-select-test")) as HTMLInputElement
    const selectSpy = vi.spyOn(secretInput, "select")
    fireEvent.focus(secretInput)
    expect(selectSpy).toHaveBeenCalledOnce()
    selectSpy.mockRestore()
  })
  it("shows a compact permission summary and preserves expiration when editing details", async () => {
    state.data = { accessCodes: [fixture] }; state.execute.mockResolvedValue(undefined)
    const user = setupUser()
    render(<AutomationSettings userId="owner" />)
    expect(screen.getByText("Create bots")).toBeInTheDocument()
    expect(screen.queryByText(/12\/day/)).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Edit Build script" }))
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "Request limits" }))
    const limitInput = screen.getByRole("spinbutton")
    expect(limitInput).toHaveValue(12)
    expect(limitInput.parentElement?.parentElement).toHaveClass("flex-col", "@md:flex-row")
    expect(limitInput.parentElement?.parentElement).not.toHaveClass("flex-wrap")
    await user.type(screen.getByRole("textbox", { name: "Name" }), " v2")
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(state.execute).toHaveBeenCalledWith({ kind: "update", id: fixture.id, data: { name: `${fixture.name} v2`, permissions: fixture.permissions } })
  })
  it("confirms the named code before deletion and retains it on failure", async () => {
    state.data = { accessCodes: [fixture] }
    state.execute.mockRejectedValue(new ApiError("Deletion unavailable", 409))
    const user = setupUser()
    render(<AutomationSettings userId="owner" />)
    await user.click(screen.getByRole("button", { name: "Delete Build script" }))
    expect(screen.getByRole("heading", { name: 'Delete "Build script"?' })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    expect(state.execute).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Delete Build script" }))
    await user.click(screen.getByRole("button", { name: "Delete code" }))
    await waitFor(() => expect(state.execute).toHaveBeenCalledWith({ kind: "delete", id: fixture.id }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't delete this access code. Try again.")
    expect(screen.getByText("Build script")).toBeInTheDocument()
  })
  it("shows contracted fallback copy when saving or deleting an access code throws a non-API error", async () => {
    state.data = { accessCodes: [fixture] }
    state.execute.mockRejectedValue(new Error("raw internal error"))
    const user = setupUser()
    render(<AutomationSettings userId="owner" />)

    await user.click(screen.getByRole("button", { name: "Delete Build script" }))
    await user.click(screen.getByRole("button", { name: "Delete code" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't delete this access code. Try again.")

    await user.click(screen.getByRole("button", { name: "Create access code" }))
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Fallback test")
    await user.click(screen.getByRole("switch", { name: "Create bots" }))
    await user.click(screen.getByRole("button", { name: "Create access code" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save this access code. Try again.")
  })
  it("renders the Setup badge for onboarding access codes", () => {
    state.data = { accessCodes: [{ ...fixture, purpose: "onboarding" }] }
    render(<AutomationSettings userId="owner" />)
    expect(screen.getByText("Setup")).toBeInTheDocument()
  })
  it("renders expired access code timestamps cleanly", () => {
    state.data = { accessCodes: [{ ...fixture, expiresAt: "2020-01-01T00:00:00.000Z" }] }
    render(<AutomationSettings userId="owner" />)
    expect(screen.getByText(/Expired/i)).toBeInTheDocument()
  })
})
