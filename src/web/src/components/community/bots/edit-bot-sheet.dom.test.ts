import { describe, it, expect, vi, beforeEach } from "vitest"
import React from "react"
import { act, fireEvent } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import type { RuntimeReasoningCatalog } from "@alook/shared"
import type { BotSummary } from "@/hooks/community/use-bots"

// Online-only UI contract (Ruthann #1274/#1280 / Shelly gate):
// - provider picker is `bot-provider-picker` radiogroup (same shape as create)
// - provider change → AlertDialog first; confirm then PATCH; dispatched toast
// - model switch → "Model switch to … dispatched" only after PATCH succeeds
// - no offline-saved / next-wake toast copy

const toastSuccess = vi.fn()
const toastError = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    success: (m: string) => toastSuccess(m),
    error: (m: string) => toastError(m),
  },
}))

const toastApiError = vi.fn()
vi.mock("@/lib/api/client", () => ({ toastApiError: (...a: unknown[]) => toastApiError(...a) }))

const updateMutateAsync = vi.fn()
vi.mock("@/hooks/community/use-bots", () => ({
  useUpdateBot: () => ({ mutateAsync: updateMutateAsync, isPending: false }),
  useUploadBotAvatar: () => ({ mutateAsync: vi.fn() }),
}))

const useMachinesMock = vi.fn()
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => useMachinesMock(),
}))

const HEALTHY_MACHINES = {
  machines: [
    {
      id: "mac1",
      daemonVersion: "0.1.24",
      availableRuntimes: [
        { id: "claude", status: "healthy" },
        { id: "codex-cli", status: "healthy" },
      ],
    },
  ],
}

const reasoningFieldRenders: Array<{
  daemonVersion: string | undefined
  value: string | null
}> = []

vi.mock("@/components/community/shell/community-sheet", () => {
  const React = require("react")
  return {
    CommunitySheet: ({ children, footer }: {
      children?: React.ReactNode
      footer?: React.ReactNode | ((requestClose: () => void) => React.ReactNode)
    }) => React.createElement(
      "div",
      { "data-mock": "sheet" },
      children,
      typeof footer === "function" ? footer(vi.fn()) : footer,
    ),
  }
})

vi.mock("@/components/ui/button", () => {
  const React = require("react")
  return {
    Button: ({ children, onClick, disabled }: any) =>
      React.createElement("button", { onClick, disabled }, children),
  }
})

vi.mock("@/components/ui/label", () => ({
  Label: ({ children }: { children?: React.ReactNode }) =>
    require("react").createElement("label", null, children),
}))

vi.mock("@/components/ui/alert-dialog", () => {
  const React = require("react")
  return {
    AlertDialog: ({
      open,
      children,
    }: {
      open: boolean
      children?: React.ReactNode
    }) => (open ? React.createElement("div", { "data-testid": "provider-confirm" }, children) : null),
    AlertDialogContent: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", null, children),
    AlertDialogHeader: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", null, children),
    AlertDialogFooter: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", null, children),
    AlertDialogTitle: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("h2", null, children),
    AlertDialogDescription: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("p", null, children),
    AlertDialogCancel: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("button", { "data-testid": "provider-cancel" }, children),
    AlertDialogAction: ({
      children,
      onClick,
    }: {
      children?: React.ReactNode
      onClick?: () => void
    }) =>
      React.createElement(
        "button",
        { "data-testid": "provider-confirm-action", onClick },
        children,
      ),
  }
})

vi.mock("@/components/brand/provider-logo", () => ({
  ProviderLogo: () => require("react").createElement("span", { "data-mock": "provider-logo" }),
}))

vi.mock("@/lib/utils", () => ({
  cn: (...a: unknown[]) => a.filter(Boolean).join(" "),
}))

vi.mock("./bot-form-fields", () => ({
  BotFormFields: ({
    setName,
    setDescription,
  }: {
    setName: (value: string) => void
    setDescription: (value: string) => void
  }) =>
    require("react").createElement(
      "div",
      null,
      require("react").createElement("button", {
        "data-testid": "set-name",
        onClick: () => setName("Renamed Bot"),
      }),
      require("react").createElement("button", {
        "data-testid": "set-description",
        onClick: () => setDescription("Updated description"),
      }),
    ),
  BotRemoteMachinesField: ({ checked, onCheckedChange, disabled }: { checked: boolean; onCheckedChange: (v: boolean) => void; disabled?: boolean }) =>
    require("react").createElement("button", {
      type: "button",
      role: "switch",
      "aria-label": "Work on other machines",
      "aria-checked": checked,
      "data-testid": "bot-allow-remote-machines-switch",
      disabled,
      onClick: () => onCheckedChange(!checked),
    }),
}))
const modelFieldRenders: Array<{ runtime: { id: string; reasoning?: unknown } | null }> = []
vi.mock("./model-field", () => {
  const React = require("react")
  return {
    ModelField: ({ runtime, onChange, error }: {
      runtime: { id: string; reasoning?: RuntimeReasoningCatalog } | null
      onChange: (v: string | null) => void
      error?: string
    }) => {
      modelFieldRenders.push({ runtime })
      return React.createElement(
        "div",
        {},
        React.createElement("button", {
          "data-testid": "set-model",
          onClick: () => onChange(
            runtime?.reasoning?.defaultModelId
            ?? (runtime?.id === "opencode" || runtime?.id === "pi" || runtime?.id === "pi-durable"
              ? "anthropic/claude-sonnet-4-6"
              : "claude-sonnet-4-6"),
          ),
        }),
        React.createElement("button", {
          "data-testid": "set-invalid-model",
          onClick: () => onChange("claude-sonnet-4-6"),
        }),
        React.createElement("button", {
          "data-testid": "set-unsafe-model",
          onClick: () => onChange("--bad model"),
        }),
        error ? React.createElement("p", { role: "alert", "data-testid": "mock-model-error" }, error) : null,
      )
    },
  }
})
vi.mock("./reasoning-effort-field", () => {
  const React = require("react")
  return {
    ReasoningEffortField: ({ onChange, daemonVersion, value, runtime }: {
      runtime: { reasoning?: RuntimeReasoningCatalog } | null
      onChange: (value: string | null) => void
      daemonVersion?: string
      value: string | null
    }) => {
      reasoningFieldRenders.push({ daemonVersion, value })
      return React.createElement("button", {
        "data-testid": "set-reasoning-effort",
        onClick: () => onChange(runtime?.reasoning?.models[0]?.supportedReasoningEfforts[0]?.value ?? "xhigh"),
      })
    },
  }
})
vi.mock("@/components/avatar", () => ({
  isPhotoAvatarUrl: () => false,
}))
vi.mock("@/lib/avatar/seed-url", () => ({
  serializeBeamSeed: (s: string) => `beam:${s}`,
  parseBeamSeed: () => true,
}))

import { EditBotSheet } from "./edit-bot-sheet"
import { readLastBotAgentPreferences, saveLastBotAgentSelection } from "@/lib/community/bots/machines"

const BOT: BotSummary = {
  id: "b1",
  name: "Blake",
  description: "",
  image: "beam:b1",
  avatarVersion: 0,
  machineId: "mac1",
  runtime: "claude",
  modelName: null,
  reasoningEffort: null,
  runtimeConfigRevision: 0,
  lastRefreshContextAt: null,
}

function renderSheet(bot: BotSummary = BOT) {
  return render(React.createElement(EditBotSheet, { bot, open: true, onOpenChange: vi.fn() }))
}

function saveButton(renderer: ReturnType<typeof render>) {
  return renderer.getByRole("button", { name: "Save" })
}

function pickRuntime(renderer: ReturnType<typeof render>, value: string) {
  fireEvent.click(renderer.container.querySelector<HTMLInputElement>(
    `input[name="edit-bot-runtime"][value="${value}"]`,
  )!)
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function runtimeRadio(renderer: ReturnType<typeof render>, value: string) {
  return renderer.container.querySelector<HTMLInputElement>(
    `input[name="edit-bot-runtime"][value="${value}"]`,
  )!
}

describe("EditBotSheet — model switch toast (online-only)", () => {
  beforeEach(() => {
    window.localStorage.clear()
    toastSuccess.mockReset()
    toastError.mockReset()
    toastApiError.mockReset()
    updateMutateAsync.mockReset()
    useMachinesMock.mockReturnValue(HEALTHY_MACHINES)
  })

  it("uses only the bot machine's catalog when another machine reports the same runtime", () => {
    const reasoning = (id: string) => ({
      updateMode: "unsupported",
      models: [{ id, supportedReasoningEfforts: [] }],
    })
    useMachinesMock.mockReturnValue({
      machines: [
        { id: "mac1", availableRuntimes: [{ id: "claude", status: "healthy", reasoning: reasoning("mac-model") }] },
        { id: "mac2", availableRuntimes: [{ id: "claude", status: "healthy", reasoning: reasoning("other-model") }] },
      ],
    })
    modelFieldRenders.length = 0
    renderSheet()
    expect(modelFieldRenders.at(-1)?.runtime?.reasoning).toEqual(reasoning("mac-model"))
  })

  it("PATCH success → 'Model switch to <new> dispatched'", async () => {
    updateMutateAsync.mockResolvedValue({ bot: { ...BOT, modelName: "claude-sonnet-4-6" } })
    const renderer = renderSheet()
    expect(renderer.getByTestId("bot-provider-picker")).toBeInTheDocument()
    fireEvent.click(renderer.getByTestId("set-model"))
    act(() => {
      fireEvent.click(saveButton(renderer))
    })
    await flush()
    expect(updateMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "b1", model: "claude-sonnet-4-6" }),
    )
    expect(toastSuccess).toHaveBeenCalledWith("Model saved: claude-sonnet-4-6")
    expect(toastSuccess.mock.calls.join(" ")).not.toMatch(/offline|next wake|applies when/i)
  })

  it.each(["opencode", "pi-durable", "cursor-sdk"])("blocks an unconfigured %s bot until a model is explicitly picked", async (runtime) => {
    updateMutateAsync.mockResolvedValue({ bot: { ...BOT, runtime } })
    const renderer = renderSheet({ ...BOT, runtime })
    expect(saveButton(renderer)).toBeDisabled()
    fireEvent.click(saveButton(renderer))
    expect(updateMutateAsync).not.toHaveBeenCalled()
    fireEvent.click(renderer.getByTestId("set-model"))
    expect(saveButton(renderer)).toBeEnabled()
    act(() => { fireEvent.click(saveButton(renderer)) })
    await flush()
    expect(updateMutateAsync).toHaveBeenCalledWith(expect.objectContaining({
      model: runtime === "opencode" || runtime === "pi-durable" ? "anthropic/claude-sonnet-4-6" : "claude-sonnet-4-6",
    }))
  })

  it.each(["opencode", "pi", "pi-durable"])("blocks malformed %s custom model format with inline error and re-enables Save on valid provider/model", (runtime) => {
    const renderer = renderSheet({ ...BOT, runtime, modelName: "anthropic/claude-sonnet-4-5" })
    fireEvent.click(renderer.getByTestId("set-invalid-model"))
    expect(renderer.getByTestId("mock-model-error")).toHaveTextContent(/company and model name/i)
    expect(saveButton(renderer)).toBeDisabled()

    fireEvent.click(renderer.getByTestId("set-model"))
    expect(renderer.queryByTestId("mock-model-error")).toBeNull()
    expect(saveButton(renderer)).toBeEnabled()
  })

  it("blocks unsafe model characters on free-form runtimes and re-enables Save on valid model", () => {
    const renderer = renderSheet({ ...BOT, runtime: "claude", modelName: null })
    fireEvent.click(renderer.getByTestId("set-unsafe-model"))
    expect(renderer.getByTestId("mock-model-error")).toHaveTextContent(/letters, numbers/i)
    expect(saveButton(renderer)).toBeDisabled()

    fireEvent.click(renderer.getByTestId("set-model"))
    expect(renderer.queryByTestId("mock-model-error")).toBeNull()
    expect(saveButton(renderer)).toBeEnabled()
  })

  it.each(["opencode", "pi-durable", "cursor-sdk"])("requires a fresh model before switching into %s and restores Default on switching back", (runtime) => {
    useMachinesMock.mockReturnValue({ machines: [{ id: "mac1", availableRuntimes: [
      { id: "claude", status: "healthy" }, { id: runtime, status: "healthy" },
    ] }] })
    const renderer = renderSheet({ ...BOT, modelName: "opus" })
    pickRuntime(renderer, runtime)
    expect(saveButton(renderer)).toBeDisabled()
    fireEvent.click(saveButton(renderer))
    expect(renderer.queryByTestId("provider-confirm")).not.toBeInTheDocument()
    expect(updateMutateAsync).not.toHaveBeenCalled()
    fireEvent.click(renderer.getByTestId("set-model"))
    fireEvent.click(saveButton(renderer))
    expect(renderer.getByTestId("provider-confirm")).toBeInTheDocument()
    pickRuntime(renderer, "claude")
    expect(saveButton(renderer)).toBeEnabled()
  })

  it("PATCH failure → toastApiError, no success toast", async () => {
    updateMutateAsync.mockRejectedValue(new Error("Bot offline"))
    const renderer = renderSheet()
    fireEvent.click(renderer.getByTestId("set-model"))
    act(() => {
      fireEvent.click(saveButton(renderer))
    })
    await flush()
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(toastApiError).toHaveBeenCalled()
  })
})

describe("EditBotSheet — reasoning effort", () => {
  beforeEach(() => {
    window.localStorage.clear()
    reasoningFieldRenders.length = 0
    toastSuccess.mockReset()
    toastApiError.mockReset()
    updateMutateAsync.mockReset()
    useMachinesMock.mockReturnValue(HEALTHY_MACHINES)
  })

  it("passes only the bot daemon version into the shared field", () => {
    renderSheet()
    expect(reasoningFieldRenders).toContainEqual({
      daemonVersion: "0.1.24",
      value: null,
    })
  })

  it("does not PATCH reasoning effort when stored Default remains unchanged", async () => {
    updateMutateAsync.mockResolvedValue({ bot: BOT })
    const renderer = renderSheet({ ...BOT, reasoningEffort: null })
    expect(saveButton(renderer)).toBeDisabled()
    fireEvent.click(renderer.getByTestId("set-description"))
    expect(saveButton(renderer)).toBeEnabled()
    act(() => {
      fireEvent.click(saveButton(renderer))
    })
    await flush()

    expect(updateMutateAsync).toHaveBeenCalledOnce()
    expect(updateMutateAsync.mock.calls[0]?.[0]).not.toHaveProperty("reasoningEffort")
  })

  it("preserves stored Low on an old daemon when saving an unrelated field", async () => {
    const bot = { ...BOT, reasoningEffort: "low" as const }
    updateMutateAsync.mockResolvedValue({
      bot: { ...bot, description: "Updated description" },
    })
    const renderer = renderSheet(bot)
    expect(reasoningFieldRenders).toContainEqual({
      daemonVersion: "0.1.24",
      value: "low",
    })

    fireEvent.click(renderer.getByTestId("set-description"))
    act(() => {
      fireEvent.click(saveButton(renderer))
    })
    await flush()

    expect(updateMutateAsync).toHaveBeenCalledOnce()
    expect(updateMutateAsync.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ id: "b1", description: "Updated description" }),
    )
    expect(updateMutateAsync.mock.calls[0]?.[0]).not.toHaveProperty("reasoningEffort")
  })

  it("edits an Antigravity native model/effort through the existing mutation", async () => {
    const bot = { ...BOT, runtime: "antigravity", modelName: "gemini-3.1-pro-low", reasoningEffort: "low" }
    const reasoning: RuntimeReasoningCatalog = {
      updateMode: "live_next_turn", defaultModelId: "gemini-3.1-pro-high",
      models: [{ id: "gemini-3.1-pro-high", supportedReasoningEfforts: [{ value: "high" }, { value: "low" }] }],
    }
    useMachinesMock.mockReturnValue({ machines: [{
      id: "mac1", daemonVersion: "0.1.43",
      availableRuntimes: [{ id: "antigravity", status: "healthy", reasoning }],
    }] })
    updateMutateAsync.mockResolvedValue({ bot, application: "next_turn" })
    const renderer = renderSheet(bot)
    expect(modelFieldRenders.at(-1)?.runtime?.reasoning).toEqual(reasoning)
    fireEvent.click(renderer.getByTestId("set-model"))
    fireEvent.click(renderer.getByTestId("set-reasoning-effort"))
    act(() => fireEvent.click(saveButton(renderer)))
    await flush()
    expect(updateMutateAsync).toHaveBeenCalledWith(expect.objectContaining({
      id: "b1", model: "gemini-3.1-pro-high", reasoningEffort: "high",
    }))
    expect(renderer.queryAllByTestId("provider-confirm")).toHaveLength(0)
  })

  it("PATCHes the explicit effort without provider confirmation and reports next-turn application", async () => {
    updateMutateAsync.mockResolvedValue({
      bot: { ...BOT, reasoningEffort: "xhigh", runtimeConfigRevision: 2 },
      application: "next_turn",
    })
    const renderer = renderSheet()
    fireEvent.click(renderer.getByTestId("set-reasoning-effort"))
    act(() => {
      fireEvent.click(saveButton(renderer))
    })
    await flush()

    expect(updateMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "b1", reasoningEffort: "xhigh" }),
    )
    expect(renderer.queryAllByTestId("provider-confirm")).toHaveLength(0)
    expect(toastSuccess).toHaveBeenCalledWith("Thinking effort saved — applies on the next reply.")
  })

  it("reports offline application when saving thinking effort while bot is offline", async () => {
    updateMutateAsync.mockResolvedValue({
      bot: { ...BOT, reasoningEffort: "xhigh", runtimeConfigRevision: 2 },
      application: "saved_not_applied",
    })
    const renderer = renderSheet()
    fireEvent.click(renderer.getByTestId("set-reasoning-effort"))
    act(() => {
      fireEvent.click(saveButton(renderer))
    })
    await flush()

    expect(toastSuccess).toHaveBeenCalledWith(
      "Thinking effort saved — applies when the bot comes online.",
    )
  })
})

describe("EditBotSheet — provider switch AlertDialog + toast", () => {
  beforeEach(() => {
    window.localStorage.clear()
    toastSuccess.mockReset()
    toastError.mockReset()
    toastApiError.mockReset()
    updateMutateAsync.mockReset()
    useMachinesMock.mockReturnValue(HEALTHY_MACHINES)
  })

  it("Save with new provider opens confirm dialog and does not PATCH yet", () => {
    const renderer = renderSheet()
    pickRuntime(renderer, "codex-cli")
    act(() => {
      fireEvent.click(saveButton(renderer))
    })
    expect(renderer.getAllByTestId("provider-confirm")).toHaveLength(1)
    expect(updateMutateAsync).not.toHaveBeenCalled()
    expect(toastSuccess).not.toHaveBeenCalled()
  })

  it.each(["codex-cli", "agy"])("confirm → PATCH with %s + cleared model, then dispatched toast", async (runtime) => {
    useMachinesMock.mockReturnValue({ machines: [{
      id: "mac1", availableRuntimes: [{ id: "claude", status: "healthy" }, { id: runtime, status: "healthy" }],
    }] })
    updateMutateAsync.mockResolvedValue({ bot: { ...BOT, runtime, modelName: null } })
    const renderer = renderSheet({ ...BOT, modelName: "claude-sonnet-4-6" })
    pickRuntime(renderer, runtime)
    act(() => {
      fireEvent.click(saveButton(renderer))
    })
    fireEvent.click(renderer.getByTestId("provider-confirm-action"))
    await flush()
    expect(updateMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "b1",
        runtime,
        model: null,
      }),
    )
    expect(toastSuccess).toHaveBeenCalledWith(`Switched AI agent to ${runtime === "agy" ? "Antigravity CLI" : runtime === "codex-cli" ? "Codex CLI" : runtime}`)
    expect(toastSuccess.mock.calls.join(" ")).not.toMatch(/offline|next wake|applies when/i)
  })

  it("cancel dialog → no PATCH", () => {
    const renderer = renderSheet()
    pickRuntime(renderer, "codex-cli")
    act(() => {
      fireEvent.click(saveButton(renderer))
    })
    expect(renderer.getByTestId("provider-cancel")).toBeInTheDocument()
    expect(updateMutateAsync).not.toHaveBeenCalled()
  })
})

describe("EditBotSheet — current unhealthy runtime stays selectable (Alli #1287 / Ruthann #1289)", () => {
  beforeEach(() => {
    window.localStorage.clear()
    useMachinesMock.mockReturnValue({
      machines: [
        {
          id: "mac1",
          availableRuntimes: [
            { id: "claude", status: "unhealthy" },
            { id: "codex-cli", status: "healthy" },
            { id: "cursor", status: "unhealthy" },
          ],
        },
      ],
    })
  })

  it("keeps selected unhealthy runtime selectable and collapses other unhealthy options into stacked hint", () => {
    const renderer = renderSheet({ ...BOT, runtime: "claude" })
    const current = runtimeRadio(renderer, "claude")
    const healthy = runtimeRadio(renderer, "codex-cli")
    expect(current.checked).toBe(true)
    expect(current.disabled).toBe(false)
    expect(healthy.disabled).toBe(false)
    expect(renderer.container.querySelector('input[name="edit-bot-runtime"][value="cursor"]')).toBeNull()
    expect(renderer.container.querySelector('[data-slot="bot-runtime-hidden-unavailable"]')).toHaveTextContent(
      "1 unavailable on this machine",
    )
  })

  it("preserves bot config on open, pins lastUsedRuntime, and restores target combo on switch", async () => {
    const codexCatalog: RuntimeReasoningCatalog = {
      updateMode: "live_next_turn",
      defaultModelId: "gpt-5.4",
      models: [{ id: "gpt-5.4", supportedReasoningEfforts: [{ value: "high" }] }],
    }
    useMachinesMock.mockReturnValue({
      machines: [
        {
          id: "mac1",
          daemonVersion: "0.1.24",
          availableRuntimes: [
            { id: "claude", status: "healthy" },
            { id: "codex-cli", status: "healthy", reasoning: codexCatalog },
          ],
        },
      ],
    })
    saveLastBotAgentSelection("viewer", "codex-cli", { model: "gpt-5.4", reasoningEffort: "high" })
    updateMutateAsync.mockResolvedValue({
      bot: { ...BOT, runtime: "codex-cli", modelName: "gpt-5.4", reasoningEffort: "high" },
    })

    const renderer = renderSheet({ ...BOT, runtime: "claude", modelName: "claude-sonnet-4-6", reasoningEffort: "low" })
    // Existing bot's runtime stays selected on open while codex-cli is pinned #1 with Last used.
    const radios = [...renderer.container.querySelectorAll<HTMLInputElement>('input[name="edit-bot-runtime"]')]
    expect(radios.map((el) => el.value)).toEqual(["codex-cli", "claude"])
    expect(runtimeRadio(renderer, "claude").checked).toBe(true)
    expect(renderer.getByText("Last used")).toBeInTheDocument()
    expect(saveButton(renderer)).toBeDisabled()

    // Explicitly switching to codex-cli restores codex-cli's saved combo and persists immediately.
    pickRuntime(renderer, "codex-cli")
    expect(runtimeRadio(renderer, "codex-cli").checked).toBe(true)
    expect(reasoningFieldRenders.at(-1)?.value).toBe("high")
    expect(readLastBotAgentPreferences("viewer").lastRuntime).toBe("codex-cli")

    act(() => { fireEvent.click(saveButton(renderer)) })
    fireEvent.click(renderer.getByTestId("provider-confirm-action"))
    await flush()
    expect(updateMutateAsync).toHaveBeenCalledWith(expect.objectContaining({
      id: "b1",
      runtime: "codex-cli",
      model: "gpt-5.4",
      reasoningEffort: "high",
    }))
  })

  it("shows a stored removed runtime as unavailable and allows switching without changing bot data first", () => {
    useMachinesMock.mockReturnValue(HEALTHY_MACHINES)
    const renderer = renderSheet({ ...BOT, runtime: "gemini", modelName: "legacy-model" })
    const removed = runtimeRadio(renderer, "gemini")
    const healthy = runtimeRadio(renderer, "codex-cli")

    expect(removed.checked).toBe(true)
    expect(removed.disabled).toBe(false)
    expect(renderer.getAllByText("unavailable", { selector: "span" })).toHaveLength(1)
    expect(healthy.disabled).toBe(false)

    fireEvent.click(healthy)
    expect(runtimeRadio(renderer, "codex-cli").checked).toBe(true)
    expect(updateMutateAsync).not.toHaveBeenCalled()
  })

  it("shows the offline reconnect notice only when the bot's machine is offline", () => {
    useMachinesMock.mockReturnValue({
      machines: [
        { id: "mac1", status: "online", availableRuntimes: [{ id: "claude", status: "healthy" }] },
      ],
    })
    const onlineView = renderSheet(BOT)
    expect(onlineView.queryByText(/Machine offline/)).toBeNull()
    onlineView.unmount()

    useMachinesMock.mockReturnValue({
      machines: [
        { id: "mac1", status: "offline", availableRuntimes: [{ id: "claude", status: "healthy" }] },
      ],
    })
    const offlineView = renderSheet(BOT)
    expect(offlineView.getByRole("status")).toHaveTextContent("Machine offline — reconnect it to switch AI agent or model.")
    expect(offlineView.getByRole("button", { name: "Reconnect machine" })).toBeVisible()
  })

  it("tracks Work on other machines dirty state, sends allowRemoteMachines patch, and shows OFF toast", async () => {
    useMachinesMock.mockReturnValue(HEALTHY_MACHINES)
    updateMutateAsync.mockResolvedValue({ bot: { ...BOT, allowRemoteMachines: false }, applied: false, deliveryError: false, application: "unchanged" })
    const view = renderSheet(BOT)
    const toggle = view.getByTestId("bot-allow-remote-machines-switch")
    expect(toggle).toHaveAttribute("aria-checked", "true")
    expect(saveButton(view)).toBeDisabled()

    act(() => { fireEvent.click(toggle) })
    expect(toggle).toHaveAttribute("aria-checked", "false")
    expect(saveButton(view)).not.toBeDisabled()

    await act(async () => { fireEvent.click(saveButton(view)) })
    expect(updateMutateAsync).toHaveBeenCalledWith(expect.objectContaining({ id: BOT.id, allowRemoteMachines: false }))
    expect(toastSuccess).toHaveBeenCalledWith("Stopped this bot from working on other machines.")
    view.unmount()

    toastSuccess.mockClear()
    updateMutateAsync.mockClear()
    updateMutateAsync.mockResolvedValue({ bot: { ...BOT, allowRemoteMachines: true }, applied: false, deliveryError: false, application: "unchanged" })
    const reEnableView = renderSheet({ ...BOT, allowRemoteMachines: false })
    const toggle2 = reEnableView.getByTestId("bot-allow-remote-machines-switch")
    expect(toggle2).toHaveAttribute("aria-checked", "false")
    act(() => { fireEvent.click(toggle2) })
    await act(async () => { fireEvent.click(saveButton(reEnableView)) })
    expect(updateMutateAsync).toHaveBeenCalledWith(expect.objectContaining({ id: BOT.id, allowRemoteMachines: true }))
    expect(toastSuccess).toHaveBeenCalledWith("Bot updated")
    reEnableView.unmount()
  })

  it("allows unrelated profile edits on a catalog-strict bot with a legacy out-of-catalog model without blocking Save", async () => {
    useMachinesMock.mockReturnValue({
      machines: [
        {
          id: "mac1",
          status: "online",
          availableRuntimes: [
            {
              id: "grok",
              status: "healthy",
              reasoning: {
                updateMode: "live_next_turn",
                models: [{ id: "grok-4.6", supportedReasoningEfforts: [] }],
              },
            },
          ],
        },
      ],
    })
    updateMutateAsync.mockResolvedValue({
      bot: { ...BOT, runtime: "grok", modelName: "grok-3-legacy", name: "RenamedGrok" },
      applied: false,
      deliveryError: false,
      application: "unchanged",
    })
    const view = renderSheet({ ...BOT, runtime: "grok", modelName: "grok-3-legacy" })
    expect(view.queryByTestId("mock-model-error")).toBeNull()

    fireEvent.click(view.getByTestId("set-description"))
    expect(saveButton(view)).not.toBeDisabled()
    await act(async () => { fireEvent.click(saveButton(view)) })
    expect(updateMutateAsync).toHaveBeenCalledWith(expect.objectContaining({ id: BOT.id, description: "Updated description" }))
    expect(updateMutateAsync.mock.calls[0]![0]).not.toHaveProperty("model")
    expect(updateMutateAsync.mock.calls[0]![0]).not.toHaveProperty("name")
    view.unmount()
  })

  it("sends only changed name/description fields so name-only & setting edits omit unchanged fields", async () => {
    useMachinesMock.mockReturnValue(HEALTHY_MACHINES)
    updateMutateAsync.mockResolvedValue({
      bot: { ...BOT, name: "Renamed Bot", description: "" },
      applied: true,
      deliveryError: false,
      application: "next_turn",
    })

    // 1. Name-only edit on a bot with empty description omits `description`.
    const nameView = renderSheet({ ...BOT, description: "" })
    fireEvent.click(nameView.getByTestId("set-name"))
    await act(async () => { fireEvent.click(saveButton(nameView)) })
    expect(updateMutateAsync).toHaveBeenCalledWith(expect.objectContaining({ id: BOT.id, name: "Renamed Bot" }))
    expect(updateMutateAsync.mock.calls[0]![0]).not.toHaveProperty("description")
    nameView.unmount()

    // 2. Setting-only edit (allowRemoteMachines) omits both `name` and `description`.
    updateMutateAsync.mockClear()
    const toggleView = renderSheet({ ...BOT, description: "Keep me" })
    act(() => { fireEvent.click(toggleView.getByTestId("bot-allow-remote-machines-switch")) })
    await act(async () => { fireEvent.click(saveButton(toggleView)) })
    expect(updateMutateAsync).toHaveBeenCalledWith(expect.objectContaining({ id: BOT.id, allowRemoteMachines: false }))
    expect(updateMutateAsync.mock.calls[0]![0]).not.toHaveProperty("name")
    expect(updateMutateAsync.mock.calls[0]![0]).not.toHaveProperty("description")
    toggleView.unmount()
  })

  it("passes localized EDIT_BOT_ERROR_MAP resolvers to toastApiError on save failure", async () => {
    useMachinesMock.mockReturnValue(HEALTHY_MACHINES)
    updateMutateAsync.mockRejectedValueOnce({ domainCode: "bot_offline" })
    const view = renderSheet()
    fireEvent.click(view.getByTestId("set-name"))
    await act(async () => { fireEvent.click(saveButton(view)) })
    await flush()
    const opts = toastApiError.mock.calls[0]?.[2] as {
      map?: Record<string, (p?: Record<string, string>) => string>
    }
    expect(opts?.map?.bot_codex_variant_required?.()).toMatch(/Codex App or Codex CLI/i)
    expect(opts?.map?.bot_model_required?.()).toMatch(/Choose a model before saving/i)
    expect(opts?.map?.bot_not_bound?.()).toMatch(/not connected|isn't connected/i)
    expect(opts?.map?.bot_offline?.()).toMatch(/offline/i)
    expect(opts?.map?.bot_runtime_unavailable?.()).toMatch(/isn't available/i)
    expect(opts?.map?.bot_runtime_unhealthy?.()).toMatch(/right now/i)
    expect(opts?.map?.bot_thinking_effort_unsupported?.({ effort: "High" })).toMatch(/High/)
    view.unmount()
  })
})
