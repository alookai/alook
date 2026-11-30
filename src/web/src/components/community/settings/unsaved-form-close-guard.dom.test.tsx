import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { tid } from "@/lib/community/testids"
import { CreateDialogShell } from "./create-dialog-shell"
import { CreateChannelDialog } from "./create-channel-dialog"
import { CategorySettingsDialog } from "./category-settings-dialog"
import { CreateServerDialog } from "./create-server-dialog"
import { CreateCategoryDialog } from "./create-category-dialog"
import { UserSettings } from "./user-settings"
import { ServerSettings } from "./server-settings"
import { useServerSettingsEditor } from "./server-settings-editor"
import type { SettingsSection } from "./settings-types"

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  error: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: Object.assign(mocks.toast, {
    error: mocks.error,
    success: mocks.toast,
    warning: mocks.toast,
  }),
}))
vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => "desktop",
  useIsMobile: () => false,
}))
vi.mock("@/hooks/community/use-billing", () => ({
  useBilling: () => ({}),
}))
vi.mock("@/components/community/billing/billing-sheet", () => ({
  BillingContent: () => null,
}))
vi.mock("@/hooks/community/use-server-panels", async (original) => ({
  ...(await original<typeof import("@/hooks/community/use-server-panels")>()),
  useInvites: () => ({ invites: [], loading: false, isFetching: false, refetch: vi.fn(), failed: false, observed: true, isCurrentRead: () => true }),
}))
vi.mock("@/hooks/community/use-bots", async (original) => ({
  ...(await original<typeof import("@/hooks/community/use-bots")>()),
  useBots: () => ({ bots: [] }),
}))

describe("unsaved form close guard — create and edit dialogs", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("CreateChannelDialog closes immediately when clean, prompts when dirty, and closes directly on submit", () => {
    const onClose = vi.fn()
    const onCreate = vi.fn()
    const view = render(
      <CreateChannelDialog category="General" onClose={onClose} onCreate={onCreate} />,
    )

    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()

    // Editing channel name marks the form dirty.
    fireEvent.change(view.getByRole("textbox", { name: "Channel name" }), {
      target: { value: "announcements" },
    })
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()

    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))
    expect(view.getByRole("textbox", { name: "Channel name" })).toHaveValue("announcements")

    // Submitting closes immediately without prompting.
    fireEvent.click(view.getByTestId(tid.createChannelSubmit))
    expect(onCreate).toHaveBeenCalledWith({ name: "announcements", type: "text" })
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()
  })

  it("CreateChannelDialog disables Save until modified in edit mode, prompts on Escape/X, and closes on Discard", () => {
    const onClose = vi.fn()
    const onCreate = vi.fn()
    const view = render(
      <CreateChannelDialog
        category="General"
        initial={{ name: "general", type: "text" }}
        onClose={onClose}
        onCreate={onCreate}
      />,
    )

    const saveButton = view.getByTestId(tid.createChannelSubmit)
    expect(saveButton).toBeDisabled()

    // Whitespace-only edits do not enable Save or mark dirty.
    fireEvent.change(view.getByRole("textbox", { name: "Channel name" }), {
      target: { value: "  general  " },
    })
    expect(saveButton).toBeDisabled()

    // Unchanged edit dialog closes directly via header X.
    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.change(view.getByRole("textbox", { name: "Channel name" }), {
      target: { value: "general-chat" },
    })
    expect(saveButton).toBeEnabled()
    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()

    fireEvent.click(view.getByRole("button", { name: "Discard" }))
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(onCreate).not.toHaveBeenCalled()
  })

  it("CategorySettingsDialog disables Save when clean, prompts on dirty Cancel, and closes directly on Save", () => {
    const onClose = vi.fn()
    const onSave = vi.fn()
    const view = render(
      <CategorySettingsDialog name="Rooms" isPrivate={false} onClose={onClose} onSave={onSave} />,
    )

    const saveButton = view.getByRole("button", { name: "Save" })
    expect(saveButton).toBeDisabled()

    fireEvent.change(view.getByRole("textbox", { name: "Category name" }), {
      target: { value: "  Rooms  " },
    })
    expect(saveButton).toBeDisabled()

    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.change(view.getByRole("textbox", { name: "Category name" }), {
      target: { value: "Projects" },
    })
    expect(saveButton).toBeEnabled()
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))

    fireEvent.click(saveButton)
    expect(onSave).toHaveBeenCalledWith("Projects")
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()
  })

  it("CreateCategoryDialog prompts when name or private toggle changes and closes directly on submit", () => {
    const onClose = vi.fn()
    const onCreate = vi.fn()
    const view = render(
      <CreateCategoryDialog onClose={onClose} onCreate={onCreate} />,
    )

    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.change(view.getByRole("textbox", { name: "Category name" }), {
      target: { value: "Ops" },
    })
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Discard" }))
    expect(onClose).toHaveBeenCalledTimes(2)

    fireEvent.click(view.getByRole("button", { name: "Create category" }))
    expect(onCreate).toHaveBeenCalledWith("Ops", { private: false })
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  it("CreateServerDialog prompts when dirty on Close, closes directly on Create server, and skips guard in preview", () => {
    const onClose = vi.fn()
    const onCreateServer = vi.fn()
    const view = render(
      <CreateServerDialog onClose={onClose} onCreateServer={onCreateServer} />,
    )

    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.change(view.getByTestId(tid.createServerName), {
      target: { value: "Studio" },
    })
    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()

    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))
    fireEvent.click(view.getByTestId(tid.createServerSubmit))
    expect(onCreateServer).toHaveBeenCalledWith("Studio", undefined)
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()

    const previewView = render(
      <CreateServerDialog onClose={vi.fn()} previewName="Walkthrough" />,
    )
    expect(previewView.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()
  })

  it("CreateDialogShell keeps preview inert and routes render-function footer close through the guard", () => {
    const onClose = vi.fn()
    const view = render(
      <CreateDialogShell
        dirty
        onClose={onClose}
        title="Sample form"
        footer={(requestClose) => (
          <button type="button" onClick={requestClose}>Dismiss</button>
        )}
      >
        <div>Body</div>
      </CreateDialogShell>,
    )

    fireEvent.click(view.getByRole("button", { name: "Dismiss" }))
    expect(onClose).not.toHaveBeenCalled()
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Discard" }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe("unsaved form close guard — UserSettings and ServerSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("guards UserSettings across tab switches and clears after saving profile changes", async () => {
    const owner = await createCommunityQueryOwner()
    const onSave = vi.fn(async () => {})
    const onClosed = vi.fn()

    function UserSettingsHost() {
      const [open, setOpen] = React.useState(true)
      const [dirty, setDirty] = React.useState(false)
      const guard = useUnsavedCloseGuard({
        open,
        dirty,
        onClose: () => {
          setOpen(false)
          onClosed()
        },
      })
      return (
        <CommunityTestProvider client={owner.client} registry={owner.registry}>
          <Dialog open={open} onOpenChange={guard.onOpenChange}>
            <DialogContent showCloseButton={false}>
              <UserSettings
                onClose={() => guard.requestClose()}
                onDirtyChange={setDirty}
                userId="viewer"
                userName="Alice"
                userEmail="alice@example.test"
                aboutMe="Hello"
                avatar="A"
                statusEmoji={null}
                statusText={null}
                onSave={onSave}
                onAccountDeleted={async () => {}}
              />
            </DialogContent>
          </Dialog>
          {dirty || guard.confirmOpen ? (
            <UnsavedChangesDialog
              open={guard.confirmOpen}
              onKeepEditing={guard.cancelDiscard}
              onDiscard={guard.confirmDiscard}
            />
          ) : null}
        </CommunityTestProvider>
      )
    }

    const view = render(<UserSettingsHost />)
    fireEvent.change(view.getByRole("textbox", { name: "Display name" }), {
      target: { value: "Alice Updated" },
    })

    // Switching tabs preserves the draft and closing still prompts.
    fireEvent.click(view.getByTestId(tid.settingsTab("appearance")))
    fireEvent.click(view.getByTestId(tid.settingsClose))
    expect(onClosed).not.toHaveBeenCalled()
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()

    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))
    fireEvent.click(view.getByTestId(tid.settingsTab("profile")))
    expect(view.getByRole("textbox", { name: "Display name" })).toHaveValue("Alice Updated")

    // Saving clears dirty so closing proceeds directly without prompting.
    fireEvent.click(view.getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(view.getByRole("button", { name: "Save changes" })).toBeDisabled())

    fireEvent.click(view.getByTestId(tid.settingsClose))
    expect(onClosed).toHaveBeenCalledTimes(1)
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()
  })

  it("guards ServerSettings across tab switches and clears after saving overview changes", async () => {
    const owner = await createCommunityQueryOwner()
    const onSave = vi.fn(async () => {})
    const onClosed = vi.fn()

    function WrappedServerSettingsHost() {
      const [open, setOpen] = React.useState(true)
      const [section, setSection] = React.useState<SettingsSection>("overview")
      const editor = useServerSettingsEditor({
        serverId: "srv_1",
        open,
        name: "Acme",
        desc: "Team server",
        onSave,
      })
      const guard = useUnsavedCloseGuard({
        open,
        dirty: editor.dirty,
        disabled: editor.pending,
        onClose: () => {
          setOpen(false)
          onClosed()
        },
      })
      return (
        <>
          <Dialog open={open} onOpenChange={guard.onOpenChange}>
            <DialogContent showCloseButton={false}>
              <ServerSettings
                isAdmin
                section={section}
                setSection={setSection}
                guardClose={false}
                onClose={() => guard.requestClose()}
                serverId="srv_1"
                serverName="Acme"
                members={[]}
                editor={editor}
                captureSaveFeedback={() => () => {}}
              />
            </DialogContent>
          </Dialog>
          {editor.dirty || guard.confirmOpen ? (
            <UnsavedChangesDialog
              open={guard.confirmOpen}
              onKeepEditing={guard.cancelDiscard}
              onDiscard={guard.confirmDiscard}
            />
          ) : null}
        </>
      )
    }

    const view = render(
      <CommunityTestProvider client={owner.client} registry={owner.registry}>
        <WrappedServerSettingsHost />
      </CommunityTestProvider>,
    )

    fireEvent.change(view.getByTestId(tid.serverSettingsName), {
      target: { value: "Acme HQ" },
    })

    // Switching tabs preserves the Overview draft and closing still prompts.
    fireEvent.click(view.getByTestId(tid.settingsTab("members")))
    fireEvent.click(view.getByTestId(tid.settingsClose))
    expect(onClosed).not.toHaveBeenCalled()
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()

    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))
    fireEvent.click(view.getByTestId(tid.settingsTab("overview")))
    expect(view.getByTestId(tid.serverSettingsName)).toHaveValue("Acme HQ")

    // Saving clears dirty so closing proceeds directly without prompting.
    fireEvent.click(view.getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("Acme HQ", "Team server"))
    await waitFor(() => expect(view.getByRole("button", { name: "Save changes" })).toBeDisabled())

    await act(async () => {
      fireEvent.click(view.getByTestId(tid.settingsClose))
    })
    expect(onClosed).toHaveBeenCalledTimes(1)
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()
  })
})
