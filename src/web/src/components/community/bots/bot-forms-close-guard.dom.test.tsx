import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { tid } from "@/lib/community/testids"
import type { BotSummary } from "@/hooks/community/use-bots"
import type { BotWebhookSummary } from "@alook/shared"

const mocks = vi.hoisted(() => ({
  machines: [
    {
      id: "mac_1",
      hostname: "dev-mac",
      displayName: "Dev Mac",
      status: "online",
      daemonVersion: "0.1.77",
      availableRuntimes: [
        { id: "claude", status: "healthy" },
        { id: "codex-cli", status: "healthy" },
      ],
    },
  ],
  updateBot: vi.fn(),
  updateBotPending: false,
  createBot: vi.fn(),
  createBotPending: false,
  uploadAvatar: vi.fn(),
  uploadAvatarPending: false,
  webhooks: [] as BotWebhookSummary[],
  createWebhook: vi.fn(),
  updateWebhook: vi.fn(),
  webhooksCreating: false,
  webhooksUpdating: false,
  sheetOnOpenChange: null as ((open: boolean, details?: { cancel?: () => void; reason?: string }) => void) | null,
}))

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => "desktop",
  useIsMobile: () => false,
}))

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({ machines: mocks.machines }),
}))

vi.mock("@/hooks/community/use-bots", () => ({
  useUpdateBot: () => ({ mutateAsync: mocks.updateBot, isPending: mocks.updateBotPending }),
  useCreateBot: () => ({ mutateAsync: mocks.createBot, isPending: mocks.createBotPending }),
  useUploadBotAvatar: () => ({ mutateAsync: mocks.uploadAvatar, isPending: mocks.uploadAvatarPending }),
}))

vi.mock("@/hooks/community/use-bot-webhooks", () => ({
  useBotWebhooks: () => ({
    data: { webhooks: mocks.webhooks },
    webhooks: mocks.webhooks,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
    createWebhook: mocks.createWebhook,
    updateWebhook: mocks.updateWebhook,
    deleteWebhook: vi.fn(),
    testWebhook: vi.fn(),
    allowSender: vi.fn(),
    startImQr: vi.fn(),
    creating: mocks.webhooksCreating,
    updating: mocks.webhooksUpdating,
    deleting: false,
    testing: false,
    testingWebhookId: null,
    togglingWebhookId: null,
    allowingSenderKey: null,
    startingQrTriggerId: null,
    gmailOAuthEnabled: true,
    pending: false,
    capture: () => Object.assign(() => {}, { signal: new AbortController().signal }),
  }),
  useGmailOAuthReturnHandoff: () => ({ connecting: false }),
  useBotWebhookDeliveries: () => ({
    data: { deliveries: [] },
    deliveries: [],
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useBotImQrStatus: () => ({
    data: undefined,
    qrState: null,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}))

vi.mock("@/components/ui/sheet", () => ({
  Sheet: ({
    open,
    onOpenChange,
    children,
  }: React.PropsWithChildren<{
    open?: boolean
    onOpenChange?: (open: boolean, details?: { cancel?: () => void; reason?: string }) => void
  }>) => {
    mocks.sheetOnOpenChange = onOpenChange ?? null
    return open ? <div data-testid="sheet-root">{children}</div> : null
  },
  SheetContent: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => (
    <div data-testid={props["data-testid"] as string | undefined}>{children}</div>
  ),
  SheetHeader: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  SheetTitle: ({ children }: React.PropsWithChildren) => <h2>{children}</h2>,
  SheetDescription: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  SheetBody: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  SheetFooter: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))

vi.mock("@/components/avatar", async (original) => ({
  ...(await original<typeof import("@/components/avatar")>()),
  AgentAvatar: ({ name }: { name: string }) => <span>{name}</span>,
  BotAvatarPicker: () => <div data-testid="avatar-picker" />,
}))

vi.mock("./bot-runtime-fields", () => ({
  BotRuntimeFields: ({
    runtime,
    model,
    onRuntimeChange,
    onModelChange,
  }: {
    runtime: string
    model: string | null
    onRuntimeChange: (next: string) => void
    onModelChange: (next: string | null) => void
  }) => (
    <div data-testid="runtime-fields" data-runtime={runtime} data-model={model ?? ""}>
      <button type="button" onClick={() => onRuntimeChange("codex-cli")}>
        Switch runtime
      </button>
      <button type="button" onClick={() => onModelChange("claude-sonnet-4-6")}>
        Pick model
      </button>
    </div>
  ),
}))

import { EditBotSheet } from "./edit-bot-sheet"
import { CreateBotSheet } from "./create-bot-sheet"
import { BotWebhooksSheet } from "./bot-webhooks-sheet"

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_1",
    name: "Blake",
    description: "Helps with triage",
    image: null,
    machineId: "mac_1",
    runtime: "claude",
    modelName: null,
    reasoningEffort: null,
    isActive: true,
    lastRefreshContextAt: null,
    ...overrides,
  } as BotSummary
}

function makeWebhook(overrides: Partial<BotWebhookSummary> = {}): BotWebhookSummary {
  return {
    id: "wh_1",
    botId: "bot_1",
    name: "alook CI",
    provider: "github",
    category: "webhook",
    transport: "cloud_webhook",
    connectionStatus: "connected",
    hasSigningSecret: true,
    hasOutboundCredentials: false,
    accessPolicy: "allowlist",
    allowedSenders: [],
    requireMentionInGroups: true,
    pairingCode: null,
    pairingExpiresAt: null,
    botUsername: null,
    botAccountLabel: null,
    region: null,
    feishuAppId: null,
    machineName: "Dev Mac",
    machineOnline: true,
    daemonLastError: null,
    eventFilter: null,
    payloadFilter: null,
    coalesce: null,
    instruction: "",
    enabled: true,
    lastTriggeredAt: null,
    createdAt: "2026-04-01T00:00:00.000Z",
    updatedAt: "2026-04-01T00:00:00.000Z",
    lastDelivery: null,
    ...overrides,
  }
}

describe("Bot form close guard and edit Save disable", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.updateBotPending = false
    mocks.createBotPending = false
    mocks.uploadAvatarPending = false
    mocks.webhooks = []
    mocks.webhooksCreating = false
    mocks.webhooksUpdating = false
    mocks.sheetOnOpenChange = null
  })

  it("EditBotSheet disables Save when clean, prompts across swipe/Cancel/X when dirty, and closes cleanly after save", async () => {
    const onOpenChange = vi.fn()
    mocks.updateBot.mockResolvedValue({ bot: makeBot({ name: "Blake 2" }), application: "applied" })
    const bot = makeBot()

    function EditHost() {
      const [open, setOpen] = React.useState(true)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Reopen edit</button>
          <EditBotSheet
            bot={bot}
            open={open}
            onOpenChange={(next) => {
              onOpenChange(next)
              setOpen(next)
            }}
          />
        </>
      )
    }

    const view = render(<EditHost />)

    expect(view.getByRole("button", { name: "Save" })).toBeDisabled()

    // Untouched sheet closes immediately without prompting.
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()

    // Reopen fresh, edit name -> enables Save and guards close paths including swipe cancel.
    fireEvent.click(view.getByRole("button", { name: "Reopen edit" }))
    const nameInput = view.getByDisplayValue("Blake")
    fireEvent.change(nameInput, { target: { value: "Blake 2" } })
    expect(view.getByRole("button", { name: "Save" })).toBeEnabled()

    const cancelSwipe = vi.fn()
    act(() => mocks.sheetOnOpenChange?.(false, { cancel: cancelSwipe, reason: "swipe" }))
    expect(cancelSwipe).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()

    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))
    expect(nameInput).toHaveValue("Blake 2")

    // While submitting, closing does not pop a discard confirmation.
    mocks.updateBotPending = true
    view.rerender(<EditHost />)
    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onOpenChange).toHaveBeenCalledTimes(2)
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()

    // Reopen, edit again, and verify successful save closes directly without prompting.
    mocks.updateBotPending = false
    view.rerender(<EditHost />)
    fireEvent.click(view.getByRole("button", { name: "Reopen edit" }))
    fireEvent.change(view.getByDisplayValue("Blake"), { target: { value: "Blake 2" } })
    fireEvent.click(view.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledTimes(3))
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()
  })

  it("CreateBotSheet treats randomized + auto-selected defaults as clean, guards edits, and closes directly on create", async () => {
    const onOpenChange = vi.fn()
    mocks.createBot.mockResolvedValue({ bot: makeBot({ id: "bot_new", name: "Custom Bot" }) })

    function CreateHost() {
      const [open, setOpen] = React.useState(true)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Reopen create</button>
          <CreateBotSheet
            open={open}
            avatarSeed="seed-1"
            onOpenChange={(next) => {
              onOpenChange(next)
              setOpen(next)
            }}
          />
        </>
      )
    }

    const view = render(<CreateHost />)

    // Wait for default machine + runtime auto-selection.
    await waitFor(() => {
      expect(view.getByTestId("runtime-fields")).toHaveAttribute("data-runtime", "claude")
    })

    // Defaults must remain clean: closing via swipe succeeds immediately.
    const cancelSwipeClean = vi.fn()
    act(() => mocks.sheetOnOpenChange?.(false, { cancel: cancelSwipeClean, reason: "swipe" }))
    expect(cancelSwipeClean).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()

    // Reopen fresh, type a bio -> marks the form dirty and guards close paths.
    fireEvent.click(view.getByRole("button", { name: "Reopen create" }))
    await waitFor(() => {
      expect(view.getByTestId("runtime-fields")).toHaveAttribute("data-runtime", "claude")
    })
    const bioInput = view.getByPlaceholderText("What is this bot for?")
    fireEvent.change(bioInput, { target: { value: "Handles deploys" } })

    const cancelSwipeDirty = vi.fn()
    act(() => mocks.sheetOnOpenChange?.(false, { cancel: cancelSwipeDirty, reason: "swipe" }))
    expect(cancelSwipeDirty).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()

    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))
    expect(bioInput).toHaveValue("Handles deploys")

    // Submitting closes directly without prompting.
    fireEvent.click(view.getByRole("button", { name: "Create bot" }))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledTimes(2))
    expect(view.queryByText("Discard unsaved changes?")).not.toBeInTheDocument()
  })

  it("BotWebhooksSheet distinguishes list vs draft states, disables edit Save when clean, and guards dirty create/edit/secret drafts", async () => {
    const onOpenChange = vi.fn()
    const existing = makeWebhook()
    mocks.webhooks = [existing]
    mocks.createWebhook.mockResolvedValue({
      webhook: makeWebhook({ id: "wh_2", name: "Stripe Hook", provider: "stripe", hasSigningSecret: false }),
      webhookUrl: "https://example.test/hooks/wh_2",
      signingSecret: null,
    })
    mocks.updateWebhook.mockResolvedValue({
      webhook: makeWebhook({ id: "wh_2", name: "Stripe Hook", provider: "stripe", hasSigningSecret: true }),
      webhookUrl: null,
      signingSecret: null,
    })

    const view = render(
      <BotWebhooksSheet bot={{ id: "bot_1", name: "Blake", image: null }} open onOpenChange={onOpenChange} />,
    )

    // List view is not a draft -> closes immediately.
    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onOpenChange).toHaveBeenCalledTimes(1)

    // Enter edit mode on existing webhook: Save changes starts disabled.
    fireEvent.click(view.getByTestId(tid.botWebhookEdit(existing.id)))
    const editSubmit = view.getByTestId(tid.botWebhookSubmit)
    expect(editSubmit).toBeDisabled()

    // Untouched edit form cancels back to list immediately.
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.queryByTestId(tid.botWebhookSubmit)).not.toBeInTheDocument()

    // Re-enter edit mode, expand Filters & name, modify name -> Save changes enables and close/Cancel prompt.
    fireEvent.click(view.getByTestId(tid.botWebhookEdit(existing.id)))
    fireEvent.click(view.getByTestId(tid.botWebhookEventFilterToggle))
    const nameInput = view.getByTestId(tid.botWebhookNameInput)
    fireEvent.change(nameInput, { target: { value: "alook CI prod" } })
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeEnabled()

    // Reverting name disables Save changes again.
    fireEvent.change(nameInput, { target: { value: "alook CI" } })
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeDisabled()

    // Editing eventFilter or coalesce marks draft dirty, and reverting clears dirty.
    const filterInput = view.getByTestId(tid.botWebhookEventFilterInput)
    fireEvent.change(filterInput, { target: { value: "workflow_run.completed" } })
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeEnabled()
    fireEvent.change(filterInput, { target: { value: "" } })
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeDisabled()
    const coalesceInput = view.getByTestId(tid.botWebhookCoalesceWindow)
    fireEvent.change(coalesceInput, { target: { value: "60" } })
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeEnabled()
    fireEvent.change(coalesceInput, { target: { value: "" } })
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeDisabled()

    // Re-dirty and test outer sheet swipe cancel + Keep editing + Cancel Discard.
    fireEvent.change(nameInput, { target: { value: "alook CI prod" } })
    const cancelSwipe = vi.fn()
    act(() => mocks.sheetOnOpenChange?.(false, { cancel: cancelSwipe, reason: "swipe" }))
    expect(cancelSwipe).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))

    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Discard" }))
    expect(view.queryByTestId(tid.botWebhookSubmit)).not.toBeInTheDocument()

    // Create flow: chooser -> Stripe -> Filters & name -> type name -> back guard -> submit.
    fireEvent.click(view.getByTestId(tid.botWebhooksCreateOpen))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("stripe")))
    fireEvent.click(view.getByTestId(tid.botWebhookEventFilterToggle))
    fireEvent.change(view.getByTestId(tid.botWebhookNameInput), { target: { value: "Stripe Hook" } })
    fireEvent.click(view.getByTestId(tid.botWebhookChangeProvider))
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))

    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() => expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument())

    // CredentialsReveal: typing an unsaved external signing key guards sheet close.
    fireEvent.change(view.getByTestId(tid.botWebhookExternalSecretInput), {
      target: { value: "whsec_unsaved_secret_value_123456" },
    })
    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))

    // Saving the external signing key clears dirty so Close proceeds immediately.
    fireEvent.click(view.getByTestId(tid.botWebhookExternalSecretSave))
    await waitFor(() => expect(mocks.updateWebhook).toHaveBeenCalledTimes(1))
    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onOpenChange).toHaveBeenCalledTimes(2)
  })
})
