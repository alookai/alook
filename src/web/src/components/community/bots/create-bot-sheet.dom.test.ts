import { BotAvatarPickerDialog } from "@/components/avatar/bot-avatar-picker-dialog"
import type { AvatarDraft } from "@/lib/avatar/model"
import { describe, it, expect, vi, beforeEach } from "vitest"
import React from "react"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as rtlRender } from "@/test/community-owner-harness"

// --- Pure helper unit tests -------------------------------------------------

import {
  normalizeRuntimes,
  firstHealthyRuntimeId,
  readLastBotAgentPreferences,
  saveLastBotAgentSelection,
} from "@/lib/community/bots/machines"
import { CreateBotSheet, firstOnlineMachineId } from "./create-bot-sheet"
import type { CommunityMachineSummary, RuntimeReasoningCatalog } from "@alook/shared"
import { hasBotCreateFieldErrors, validateBotCreateFields } from "./bot-form-validation"

it("guards programmatic create submissions while preserving other backend defaults", () => {
  for (const [runtime, model, invalid] of [["opencode", null, true], ["opencode", "   ", true], ["opencode", "provider/custom", false], ["pi-durable", null, true], ["pi-durable", "  ", true], ["pi-durable", "provider/custom", false], ["cursor-sdk", null, true], ["cursor-sdk", "  ", true], ["cursor-sdk", "provider/custom", false], ["codex-cli", null, false]] as const) {
    const errors = validateBotCreateFields({ name: "Bot", machineId: "mac", runtime, model })
    expect(hasBotCreateFieldErrors(errors)).toBe(invalid)
    expect(errors.model).toBe(invalid ? "Choose a model before saving" : undefined)
  }
})

function machine(over: Partial<CommunityMachineSummary>): CommunityMachineSummary {
  return {
    id: "m1",
    hostname: "host",
    displayName: "",
    platform: "darwin",
    arch: "arm64",
    osRelease: "",
    daemonVersion: "0",
    lastSeenAt: null,
    status: "online",
    availableRuntimes: [],
    createdAt: "",
    updatedAt: "",
    ...over,
  }
}

describe("firstOnlineMachineId", () => {
  it("returns the first online machine id, skipping a leading offline one", () => {
    const machines = [
      machine({ id: "off", status: "offline" }),
      machine({ id: "on", status: "online" }),
    ]
    expect(firstOnlineMachineId(machines)).toBe("on")
  })

  it("returns '' when no machine is online", () => {
    expect(firstOnlineMachineId([machine({ id: "a", status: "offline" })])).toBe("")
  })

  it("returns '' for an empty list", () => {
    expect(firstOnlineMachineId([])).toBe("")
  })
})

describe("normalizeRuntimes", () => {
  it("returns [] when availableRuntimes is missing", () => {
    expect(normalizeRuntimes(undefined)).toEqual([])
    // legacy summary missing the field entirely
    const legacy = { ...machine({}) } as CommunityMachineSummary
    delete (legacy as { availableRuntimes?: unknown }).availableRuntimes
    expect(normalizeRuntimes(legacy)).toEqual([])
  })

  it("normalizes bare-string legacy entries to healthy", () => {
    const m = machine({
      availableRuntimes: ["claude"] as unknown as CommunityMachineSummary["availableRuntimes"],
    })
    expect(normalizeRuntimes(m)).toEqual([{ id: "claude", unhealthy: false }])
  })

  it("marks status:'unhealthy' entries unhealthy and sorts healthy-first", () => {
    const m = machine({
      availableRuntimes: [
        { id: "sick", status: "unhealthy" },
        { id: "ok", status: "healthy" },
      ] as unknown as CommunityMachineSummary["availableRuntimes"],
    })
    expect(normalizeRuntimes(m)).toEqual([
      { id: "ok", unhealthy: false },
      { id: "sick", unhealthy: true },
    ])
  })
})

describe("firstHealthyRuntimeId", () => {
  it("returns the first healthy runtime id, skipping unhealthy ones", () => {
    expect(
      firstHealthyRuntimeId([
        { id: "ok", unhealthy: false },
        { id: "sick", unhealthy: true },
      ]),
    ).toBe("ok")
  })

  it("returns '' when every runtime is unhealthy", () => {
    expect(firstHealthyRuntimeId([{ id: "sick", unhealthy: true }])).toBe("")
  })

  it("returns '' for an empty list", () => {
    expect(firstHealthyRuntimeId([])).toBe("")
  })
})

// --- Component auto-select tests --------------------------------------------
//
// Mock the sheet shell and heavy children to render passthrough, and mock the data/mutation
// hooks.

const useMachinesMock = vi.fn()
const createMutateAsync = vi.fn()

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => useMachinesMock(),
}))

vi.mock("@/hooks/community/use-bots", () => ({
  useCreateBot: () => ({ mutateAsync: createMutateAsync, isPending: false }),
  useUploadBotAvatar: () => ({ mutateAsync: vi.fn() }),
}))

vi.mock("@/components/community/shell/community-sheet", () => {
  return {
    CommunitySheet: ({ children, footer, description, dirty }: {
      description?: React.ReactNode
      dirty?: boolean
      children?: React.ReactNode
      footer?: React.ReactNode | ((requestClose: () => void) => React.ReactNode)
    }) => React.createElement(
      "div",
      { "data-mock": "sheet", "data-dirty": String(Boolean(dirty)) },
      React.createElement("div", { "data-testid": "sheet-description" }, description),
      children,
      typeof footer === "function" ? footer(vi.fn()) : footer,
    ),
  }
})

const avatarFixture = { renderPicker: false }
type CropProps = { imageSrc: string; onCropped: (file: File) => void; onCancel: () => void }
const cropRenders: CropProps[] = []
vi.mock("@/components/community/image-crop-dialog", () => ({ ImageCropDialog: (props: CropProps) => { cropRenders.push(props); return React.createElement("div", { "data-crop-source": props.imageSrc }) } }))
vi.mock("@/components/avatar/generated-avatar", () => ({ GeneratedAvatar: () => React.createElement("span") }))
const botFormFieldsRenders: Array<{ avatarDraft: AvatarDraft & { image?: string }; onAvatarChange: (draft: AvatarDraft) => void }> = []
vi.mock("./bot-form-fields", () => ({
  BotFormFields: ({ avatarDraft, onAvatarChange }: { avatarDraft: AvatarDraft; onAvatarChange: (draft: AvatarDraft) => void }) => {
    botFormFieldsRenders.push({ avatarDraft, onAvatarChange })
    if (avatarFixture.renderPicker) return React.createElement(BotAvatarPickerDialog, { image: avatarDraft.kind === "photo" ? avatarDraft.previewUrl : avatarDraft.image, onChange: onAvatarChange })
    return React.createElement("div", { "data-mock": "form-fields" })
  },
  BotRemoteMachinesField: ({ checked, onCheckedChange, disabled }: { checked: boolean; onCheckedChange: (v: boolean) => void; disabled?: boolean }) =>
    React.createElement("button", {
      type: "button",
      role: "switch",
      "aria-label": "Work on other machines",
      "aria-checked": checked,
      "data-testid": "bot-allow-remote-machines-switch",
      disabled,
      onClick: () => onCheckedChange(!checked),
    }),
}))

// Capture ModelField's incoming `value` so we can assert the create sheet
// resets the model to null (Default) on a runtime change.
const modelFieldRenders: Array<{ runtime: { id: string; reasoning?: unknown } | null; value: string | null }> = []
const reasoningDaemonVersionRenders: Array<string | undefined> = []
vi.mock("./model-field", () => ({
  ModelField: ({ runtime, value, onChange }: { runtime: { id: string; reasoning?: RuntimeReasoningCatalog } | null; value: string | null; onChange: (value: string | null) => void }) => {
    modelFieldRenders.push({ runtime, value })
    return React.createElement("button", { "data-mock": "model-field", "data-value": value ?? "", "data-testid": "set-model", onClick: () => onChange(runtime?.reasoning?.defaultModelId ?? null) })
  },
}))

vi.mock("./reasoning-effort-field", () => ({
  ReasoningEffortField: ({ onChange, daemonVersion, runtime, value }: {
    runtime: { reasoning?: RuntimeReasoningCatalog } | null
    value: string | null
    onChange: (value: string | null) => void
    daemonVersion?: string
  }) => {
    reasoningDaemonVersionRenders.push(daemonVersion)
    return React.createElement("button", {
      "data-testid": "set-reasoning-effort",
      "data-value": value ?? "",
      onClick: () => onChange(runtime?.reasoning?.models[0]?.supportedReasoningEfforts[0]?.value ?? "xhigh"),
    })
  },
}))

vi.mock("@/components/brand/provider-logo", () => ({
  ProviderLogo: () => React.createElement("span", { "data-mock": "provider-logo" }),
}))

type Radio = { name: string; value: string; checked: boolean }

function radios(renderer: ReturnType<typeof rtlRender>, name: string): Radio[] {
  return [...renderer.container.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`)]
    .map((input) => ({ name: input.name, value: input.value, checked: input.checked }))
}

function checkedValue(renderer: ReturnType<typeof rtlRender>, name: string): string | null {
  return radios(renderer, name).find((r) => r.checked)?.value ?? null
}

function onlineMachine(
  id: string,
  runtimes: Array<string | { id: string; status?: "healthy" | "unhealthy"; reasoning?: RuntimeReasoningCatalog }>,
  over: Partial<CommunityMachineSummary> = {},
): CommunityMachineSummary {
  return machine({
    id,
    status: "online",
    availableRuntimes: runtimes.map((rt) => (
      typeof rt === "string" ? { id: rt, status: "healthy" } : { status: "healthy", ...rt }
    )) as unknown as CommunityMachineSummary["availableRuntimes"],
    ...over,
  })
}

function setMachines(...machines: CommunityMachineSummary[]) {
  useMachinesMock.mockReturnValue({ machines })
}

function render(props: Partial<React.ComponentProps<typeof CreateBotSheet>> = {}) {
  return rtlRender(
    React.createElement(CreateBotSheet, { open: true, onOpenChange: vi.fn(), ...props }),
  )
}

describe("CreateBotSheet — auto-select defaults", () => {
  beforeEach(() => {
    window.localStorage.clear()
    useMachinesMock.mockReset()
    createMutateAsync.mockReset()
    createMutateAsync.mockResolvedValue({ bot: { id: "b1", name: "MyBot" } })
    botFormFieldsRenders.length = 0
    reasoningDaemonVersionRenders.length = 0
  })

  it("shows the optional delegate callout and respects busy state", () => {
    useMachinesMock.mockReturnValue({ machines: [] })
    const onAskBotToCreate = vi.fn()
    const view = render({ onAskBotToCreate })
    expect(view.getByText("Or let a bot set this up")).toBeInTheDocument()
    const button = view.getByRole("button", { name: "Ask your bot" })
    fireEvent.click(button)
    expect(onAskBotToCreate).toHaveBeenCalledOnce()
    view.rerender(React.createElement(CreateBotSheet, { open: true, onOpenChange: vi.fn(), onAskBotToCreate, askingBotToCreate: true }))
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute("aria-busy", "true")
    fireEvent.click(button)
    expect(onAskBotToCreate).toHaveBeenCalledOnce()
    view.rerender(React.createElement(CreateBotSheet, { open: true, onOpenChange: vi.fn() }))
    expect(view.queryByRole("button", { name: "Ask your bot" })).toBeNull()
  })

  it("uses the guide companion seed for a guided bot avatar", () => {
    useMachinesMock.mockReturnValue({ machines: [] })
    render({ avatarSeed: "guide-face-7" })

    expect(botFormFieldsRenders.at(-1)?.avatarDraft.image).toBe("avatar:beam:guide-face-7")
  })

  it.each(["opencode", "pi-durable", "cursor-sdk"] as const)("requires an explicit %s model", async runtime => {
    useMachinesMock.mockReturnValue({ machines: [machine({ id: "mac", availableRuntimes: [{
      id: runtime, status: "healthy", reasoning: {
        updateMode: "unsupported", defaultModelId: "provider/picked", models: [{ id: "provider/picked", supportedReasoningEfforts: [] }],
      },
    }] })] })
    const renderer = render()
    const create = renderer.getByRole("button", { name: "Create bot" })
    expect(renderer.getByTestId("set-model")).toBeInTheDocument()
    expect(create).toBeDisabled()
    fireEvent.click(create)
    expect(createMutateAsync).not.toHaveBeenCalled()
    fireEvent.click(renderer.getByTestId("set-model"))
    expect(create).toBeEnabled()
    await act(async () => { fireEvent.click(create); await Promise.resolve() })
    expect(createMutateAsync).toHaveBeenCalledWith(expect.objectContaining({ runtime, model: "provider/picked" }))
  })

  it("pre-checks the machine and runtime with one online machine + one healthy runtime", () => {
    setMachines(onlineMachine("mac", ["claude"], { daemonVersion: "0.1.24" }))
    const renderer = render()
    expect(checkedValue(renderer, "bot-machine")).toBe("mac")
    expect(checkedValue(renderer, "bot-runtime")).toBe("claude")
    expect(reasoningDaemonVersionRenders).toContain("0.1.24")
  })

  it("resolves the [] → populated async race by auto-selecting once data arrives", () => {
    // First render: machines empty (query still loading).
    setMachines()
    const renderer = render()
    expect(checkedValue(renderer, "bot-machine")).toBe(null)

    // Data arrives a tick later — re-render the SAME instance.
    setMachines(onlineMachine("mac", ["claude"]))
    act(() => {
      renderer.rerender(
        React.createElement(CreateBotSheet, { open: true, onOpenChange: vi.fn() }),
      )
    })
    expect(checkedValue(renderer, "bot-machine")).toBe("mac")
    expect(checkedValue(renderer, "bot-runtime")).toBe("claude")
  })

  it("skips a leading offline machine and picks the first online one", () => {
    setMachines(machine({ id: "off", status: "offline" }), onlineMachine("on", ["claude"]))
    const renderer = render()
    expect(checkedValue(renderer, "bot-machine")).toBe("on")
  })

  it("selects nothing when no machine is online", () => {
    setMachines(machine({ id: "off", status: "offline" }))
    const renderer = render()
    expect(checkedValue(renderer, "bot-machine")).toBe(null)
    // Runtime section is hidden entirely when no machine is selected.
    expect(radios(renderer, "bot-runtime")).toHaveLength(0)
  })

  it("pre-selects the machine but not the runtime when the only runtime is unhealthy", () => {
    setMachines(onlineMachine("mac", [{ id: "sick", status: "unhealthy" }]))
    const renderer = render()
    expect(checkedValue(renderer, "bot-machine")).toBe("mac")
    expect(checkedValue(renderer, "bot-runtime")).toBe(null)
  })

  it("resets the model to Default (null) when the user switches machine/runtime", () => {
    setMachines(
      onlineMachine("mac", [{
        id: "claude",
        reasoning: { updateMode: "unsupported", defaultModelId: "claude-model", models: [{ id: "claude-model", supportedReasoningEfforts: [] }] },
      }]),
      onlineMachine("server", ["codex-cli"]),
    )
    modelFieldRenders.length = 0
    const renderer = render()
    expect(checkedValue(renderer, "bot-machine")).toBe("mac")
    expect(checkedValue(renderer, "bot-runtime")).toBe("claude")
    fireEvent.click(renderer.getByTestId("set-model"))
    expect(modelFieldRenders.at(-1)?.value).toBe("claude-model")
    const serverRadio = renderer.container.querySelector<HTMLInputElement>(
      'input[name="bot-machine"][value="server"]',
    )!
    fireEvent.click(serverRadio)
    expect(checkedValue(renderer, "bot-machine")).toBe("server")
    expect(checkedValue(renderer, "bot-runtime")).toBe("codex-cli")
    const last = modelFieldRenders.at(-1)!
    expect(last.runtime?.id).toBe("codex-cli")
    expect(last.value).toBeNull()
  })

  it("passes only the selected machine's same-runtime catalog to ModelField", () => {
    const catalog = (id: string) => ({
      updateMode: "unsupported" as const,
      models: [{ id, supportedReasoningEfforts: [] }],
    })
    useMachinesMock.mockReturnValue({
      machines: [
        machine({
          id: "machine-a",
          status: "online",
          availableRuntimes: [{ id: "codex-cli", status: "healthy", reasoning: catalog("a-model") }],
        }),
        machine({
          id: "machine-b",
          status: "online",
          availableRuntimes: [{ id: "codex-cli", status: "healthy", reasoning: catalog("b-model") }],
        }),
      ],
    })
    modelFieldRenders.length = 0
    const renderer = render()
    expect(modelFieldRenders.at(-1)?.runtime?.reasoning).toEqual(catalog("a-model"))

    const machineB = renderer.container.querySelector<HTMLInputElement>(
      'input[name="bot-machine"][value="machine-b"]',
    )!
    fireEvent.click(machineB)
    expect(modelFieldRenders.at(-1)?.runtime?.reasoning).toEqual(catalog("b-model"))

    const machineA = renderer.container.querySelector<HTMLInputElement>(
      'input[name="bot-machine"][value="machine-a"]',
    )!
    fireEvent.click(machineA)
    expect(modelFieldRenders.at(-1)?.runtime?.reasoning).toEqual(catalog("a-model"))
  })

  it("creates AGY with exact native model/effort and keeps Default null", async () => {
    const reasoning = {
      updateMode: "live_next_turn" as const,
      defaultModelId: "gemini-3.1-pro-high",
      models: [{ id: "gemini-3.1-pro-high", displayName: "Gemini 3.1 Pro (High)",
        supportedReasoningEfforts: [{ value: "high" as const }, { value: "low" as const }] }],
    }
    useMachinesMock.mockReturnValue({ machines: [machine({
      id: "mac", daemonVersion: "0.1.43",
      availableRuntimes: [{ id: "agy", status: "healthy", reasoning }],
    })] })
    const renderer = render()
    expect(modelFieldRenders.at(-1)?.runtime).toEqual({ id: "agy", unhealthy: false, reasoning })
    expect(modelFieldRenders.at(-1)?.value).toBeNull()
    fireEvent.click(renderer.getByTestId("set-model"))
    fireEvent.click(renderer.getByTestId("set-reasoning-effort"))
    await act(async () => {
      fireEvent.click(renderer.getByRole("button", { name: "Create bot" }))
      await Promise.resolve()
    })
    expect(createMutateAsync).toHaveBeenCalledWith(expect.objectContaining({
      machineId: "mac", runtime: "agy", model: "gemini-3.1-pro-high", reasoningEffort: "high",
    }))
  })

  it("creates agy Default without inventing a catalog or effort override and hides retired antigravity", async () => {
    useMachinesMock.mockReturnValue({ machines: [machine({
      id: "mac", availableRuntimes: [{ id: "antigravity", status: "healthy" }, { id: "agy", status: "healthy" }],
    })] })
    const renderer = render()
    await act(async () => {
      fireEvent.click(renderer.getByRole("button", { name: "Create bot" }))
      await Promise.resolve()
    })
    expect(createMutateAsync).toHaveBeenCalledWith(expect.objectContaining({
      machineId: "mac", runtime: "agy", model: null, reasoningEffort: null,
    }))
  })

  it("includes the selected runtime-reported reasoning effort in create", async () => {
    setMachines(onlineMachine("mac", [{
      id: "codex-cli",
      reasoning: {
        updateMode: "live_next_turn",
        defaultModelId: "gpt-5",
        models: [{ id: "gpt-5", supportedReasoningEfforts: [{ value: "xhigh" }] }],
      },
    }]))
    const renderer = render()
    fireEvent.click(renderer.getByTestId("set-reasoning-effort"))
    await act(async () => {
      fireEvent.click(renderer.getByRole("button", { name: "Create bot" }))
      await Promise.resolve()
    })

    expect(createMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ machineId: "mac", runtime: "codex-cli", reasoningEffort: "xhigh" }),
    )
  })

  it("does not overwrite a chosen machine when a presence refetch changes the array", () => {
    setMachines(onlineMachine("mac", ["claude"]), onlineMachine("server", ["codex-cli"]))
    const renderer = render()

    // User picks the second machine explicitly.
    const serverRadio = renderer.container.querySelector<HTMLInputElement>(
      'input[name="bot-machine"][value="server"]',
    )!
    fireEvent.click(serverRadio)
    expect(checkedValue(renderer, "bot-machine")).toBe("server")

    // A presence tick delivers a NEW array identity (same data).
    setMachines(onlineMachine("mac", ["claude"]), onlineMachine("server", ["codex-cli"]))
    act(() => {
      renderer.rerender(
        React.createElement(CreateBotSheet, { open: true, onOpenChange: vi.fn() }),
      )
    })
    // Choice stands.
    expect(checkedValue(renderer, "bot-machine")).toBe("server")
    expect(checkedValue(renderer, "bot-runtime")).toBe("codex-cli")
  })

  it("pins last used agent #1, restores its model/effort with dirty=false, and switches combos stably", () => {
    const codexCatalog: RuntimeReasoningCatalog = {
      updateMode: "live_next_turn",
      defaultModelId: "gpt-5.4",
      models: [{ id: "gpt-5.4", supportedReasoningEfforts: [{ value: "high" }, { value: "low" }] }],
    }
    const claudeCatalog: RuntimeReasoningCatalog = {
      updateMode: "live_next_turn",
      defaultModelId: "claude-opus-4-5",
      models: [{ id: "claude-opus-4-5", supportedReasoningEfforts: [{ value: "medium" }] }],
    }
    saveLastBotAgentSelection("viewer", "claude", { model: "claude-opus-4-5", reasoningEffort: "medium" })
    saveLastBotAgentSelection("viewer", "codex-cli", { model: "gpt-5.4", reasoningEffort: "high" })
    setMachines(
      onlineMachine("mac", [
        { id: "claude", reasoning: claudeCatalog },
        { id: "codex-cli", reasoning: codexCatalog },
        { id: "cursor", status: "unhealthy" },
      ]),
      onlineMachine("backup", [{ id: "claude", reasoning: claudeCatalog }]),
    )

    const view = render()
    expect(radios(view, "bot-runtime").map((r) => r.value)).toEqual(["codex-cli", "claude"])
    expect(checkedValue(view, "bot-runtime")).toBe("codex-cli")
    expect(view.getByTestId("set-model")).toHaveAttribute("data-value", "gpt-5.4")
    expect(view.getByTestId("set-reasoning-effort")).toHaveAttribute("data-value", "high")
    expect(view.container.querySelector('[data-mock="sheet"]')).toHaveAttribute("data-dirty", "false")
    expect(view.container.querySelector('[data-slot="bot-runtime-hidden-unavailable"]')).toHaveTextContent(
      "1 unavailable on this machine",
    )

    // Switching to Claude restores Claude's saved combo without jumping rows mid-click.
    fireEvent.click(view.container.querySelector<HTMLInputElement>('input[name="bot-runtime"][value="claude"]')!)
    expect(radios(view, "bot-runtime").map((r) => r.value)).toEqual(["codex-cli", "claude"])
    expect(checkedValue(view, "bot-runtime")).toBe("claude")
    expect(view.getByTestId("set-model")).toHaveAttribute("data-value", "claude-opus-4-5")
    expect(view.getByTestId("set-reasoning-effort")).toHaveAttribute("data-value", "medium")
    expect(readLastBotAgentPreferences("viewer").lastRuntime).toBe("claude")

    // Switching machine re-evaluates preferred healthy runtime + saved combo.
    fireEvent.click(view.container.querySelector<HTMLInputElement>('input[name="bot-machine"][value="backup"]')!)
    expect(checkedValue(view, "bot-runtime")).toBe("claude")
    expect(view.getByTestId("set-model")).toHaveAttribute("data-value", "claude-opus-4-5")
    view.unmount()

    // Reopening pins Claude at #1 with Last used badge and its saved combo.
    const reopened = render()
    expect(radios(reopened, "bot-runtime").map((r) => r.value)).toEqual(["claude", "codex-cli"])
    expect(checkedValue(reopened, "bot-runtime")).toBe("claude")
    expect(reopened.getByText("Last used")).toBeInTheDocument()
    reopened.unmount()
  })
})

describe("actual create-sheet avatar ownership", () => {
  it("keeps an accepted photo after picker unmount, but releases it on parent replacement", async () => {
    useMachinesMock.mockReturnValue({ machines: [] })
    avatarFixture.renderPicker = true
    cropRenders.length = 0
    const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL"), originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL")
    const createUrl = vi.fn().mockReturnValueOnce("blob:source-a").mockReturnValueOnce("blob:source-b").mockReturnValueOnce("blob:accepted")
    const revoke = vi.fn()
    Object.defineProperties(URL, { createObjectURL: { configurable: true, writable: true, value: createUrl }, revokeObjectURL: { configurable: true, writable: true, value: revoke } })
    const props = { open: true, onOpenChange: vi.fn() }
    const view = render(props)
    try {
      fireEvent.click(view.getByRole("button", { name: "Choose bot avatar" }))
      fireEvent.click(view.getByRole("tab", { name: "Photo" }))
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(input, { target: { files: [new File(["a"], "a.png", { type: "image/png" })] } })
      await waitFor(() => expect(cropRenders.length).toBeGreaterThan(0))
      const a = cropRenders.at(-1)!
      fireEvent.change(input, { target: { files: [new File(["b"], "b.png", { type: "image/png" })] } })
      await waitFor(() => expect(cropRenders.at(-1)).not.toBe(a))
      const b = cropRenders.at(-1)!
      expect(revoke.mock.calls).toEqual([["blob:source-a"]])
      act(() => a.onCropped(new File(["stale"], "stale.webp", { type: "image/webp" })))
      expect(createUrl).toHaveBeenCalledTimes(2)
      expect(document.querySelector('[data-crop-source="blob:source-b"]')).not.toBeNull()
      act(() => b.onCropped(new File(["accepted"], "accepted.webp", { type: "image/webp" })))
      await waitFor(() => expect(botFormFieldsRenders.at(-1)?.avatarDraft).toMatchObject({ kind: "photo", previewUrl: "blob:accepted" }))
      expect(document.querySelector('[data-crop-source]')).toBeNull()
      avatarFixture.renderPicker = false
      view.rerender(React.createElement(CreateBotSheet, props))
      expect(revoke.mock.calls).toEqual([["blob:source-a"], ["blob:source-b"]])
      const photo = botFormFieldsRenders.at(-1)!.avatarDraft
      act(() => botFormFieldsRenders.at(-1)!.onAvatarChange({ ...photo }))
      expect(revoke).toHaveBeenCalledTimes(2)
      act(() => botFormFieldsRenders.at(-1)!.onAvatarChange({ kind: "procedural", image: "avatar:beam:new" }))
      expect(revoke.mock.calls).toEqual([["blob:source-a"], ["blob:source-b"], ["blob:accepted"]])
      view.unmount()
      expect(revoke).toHaveBeenCalledTimes(3)
    } finally {
      avatarFixture.renderPicker = false; view.unmount()
      if (originalCreate) Object.defineProperty(URL, "createObjectURL", originalCreate); else Reflect.deleteProperty(URL, "createObjectURL")
      if (originalRevoke) Object.defineProperty(URL, "revokeObjectURL", originalRevoke); else Reflect.deleteProperty(URL, "revokeObjectURL")
    }
  })
})

it("offers explicit sources for new bots and retains a healthy legacy binding during edit", () => {
  const m = machine({ availableRuntimes: [{ id: "codex", status: "healthy" }, { id: "codex-app", status: "unhealthy" }, { id: "codex-cli", status: "healthy" }] })
  expect(normalizeRuntimes(m)).toEqual([{ id: "codex-cli", unhealthy: false }, { id: "codex-app", unhealthy: true }])
  expect(normalizeRuntimes(m, "codex")).toContainEqual({ id: "codex", unhealthy: false })
})

describe("CreateBotSheet — success toast Open DM action", () => {
  beforeEach(() => {
    window.localStorage.clear()
    useMachinesMock.mockReset()
    createMutateAsync.mockReset()
  })

  it("attaches an Open DM toast action that navigates to /c/me/<dmId> only when clicked", async () => {
    const { toast } = await import("sonner")
    const { useCommunityRuntime } = await import("@/stores/community/runtime")
    const toastSuccess = vi.spyOn(toast, "success")
    setMachines(onlineMachine("mac", ["claude"]))
    createMutateAsync.mockResolvedValueOnce({ bot: { id: "b1", name: "MyBot" }, dmId: "dm-new-1" })
    const cancelPendingNavigation = vi.fn()
    const navigatePath = vi.fn()
    function Harness() {
      const runtime = useCommunityRuntime()
      React.useEffect(() => {
        runtime.ui.actions.registerUiHandlers({ cancelPendingNavigation, navigatePath })
      }, [runtime])
      return React.createElement(CreateBotSheet, { open: true, onOpenChange: vi.fn() })
    }
    const view = rtlRender(React.createElement(Harness))

    try {
      await waitFor(() => expect(checkedValue(view, "bot-runtime")).toBe("claude"))
      fireEvent.click(view.getByRole("button", { name: "Create bot" }))
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1))

      // Stays on My Bots until the user clicks "Open DM".
      expect(navigatePath).not.toHaveBeenCalled()

      const [, options] = toastSuccess.mock.calls[0] as [string, { action?: { label: string; onClick: () => void } } | undefined]
      expect(options?.action?.label).toBe("Open DM")
      options?.action?.onClick()

      expect(cancelPendingNavigation).toHaveBeenCalledTimes(1)
      expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/dm-new-1")
    } finally {
      toastSuccess.mockRestore()
      view.unmount()
    }
  })

  it("omits the Open DM toast action when dmId is absent", async () => {
    const { toast } = await import("sonner")
    const toastSuccess = vi.spyOn(toast, "success")
    setMachines(onlineMachine("mac", ["claude"]))
    createMutateAsync.mockResolvedValueOnce({ bot: { id: "b1", name: "MyBot" }, dmId: null })
    const view = render()

    try {
      await waitFor(() => expect(checkedValue(view, "bot-runtime")).toBe("claude"))
      fireEvent.click(view.getByRole("button", { name: "Create bot" }))
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1))

      const [, options] = toastSuccess.mock.calls[0] as [string, { action?: unknown } | undefined]
      expect(options).toBeUndefined()
    } finally {
      toastSuccess.mockRestore()
      view.unmount()
    }
  })

  it("replaces legacy paired dead-ends with actionable Connect a machine and Open Machines controls", () => {
    const onOpenMachines = vi.fn()
    setMachines()
    const emptyView = render({ onOpenMachines })
    expect(emptyView.queryByText(/paired/i)).toBeNull()
    expect(emptyView.getByText(/No connected machines yet/)).toBeVisible()
    fireEvent.click(emptyView.getByRole("button", { name: "Connect machine" }))
    expect(onOpenMachines).toHaveBeenCalledTimes(1)
    emptyView.unmount()

    setMachines(machine({ id: "m_off", status: "offline", availableRuntimes: [] }))
    const offlineView = render({ onOpenMachines })
    expect(offlineView.getByText(/All machines are offline/)).toBeVisible()
    fireEvent.click(offlineView.getByRole("button", { name: "Open Machines" }))
    expect(onOpenMachines).toHaveBeenCalledTimes(2)
    offlineView.unmount()

    setMachines(onlineMachine("m_empty", []))
    const noRuntimeView = render({ onOpenMachines })
    expect(noRuntimeView.getByText(/No AI agents found on this machine\./)).toBeVisible()
    fireEvent.click(noRuntimeView.getByRole("button", { name: "Open Machines" }))
    expect(onOpenMachines).toHaveBeenCalledTimes(3)
    noRuntimeView.unmount()
  })

  it("defaults Work on other machines switch to ON, sends allowRemoteMachines: false when toggled off", async () => {
    setMachines(onlineMachine("mac", ["claude"]))
    createMutateAsync.mockResolvedValue({ bot: { id: "b1", name: "MyBot" }, dmId: null })
    const view = render()
    try {
      await waitFor(() => expect(checkedValue(view, "bot-runtime")).toBe("claude"))
      const toggle = view.getByTestId("bot-allow-remote-machines-switch")
      expect(toggle).toHaveAttribute("aria-checked", "true")

      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute("aria-checked", "false")
      fireEvent.click(view.getByRole("button", { name: "Create bot" }))
      await waitFor(() => expect(createMutateAsync).toHaveBeenCalledTimes(1))
      expect(createMutateAsync).toHaveBeenCalledWith(expect.objectContaining({ allowRemoteMachines: false }))
    } finally {
      view.unmount()
    }
  })

  it("toasts localized domain error messages when bot creation fails", async () => {
    const { toast } = await import("sonner")
    const toastError = vi.spyOn(toast, "error").mockImplementation(() => "")
    setMachines(onlineMachine("mac", ["claude"]))
    const cases: Array<[string, RegExp]> = [
      ["bot_id_conflict", /ID already exists/i],
      ["bot_limit_reached", /Bot limit reached/i],
      ["bot_model_required", /Choose a model before saving/i],
    ]
    try {
      for (const [domainCode, expected] of cases) {
        toastError.mockClear()
        createMutateAsync.mockRejectedValueOnce({ domainCode })
        const view = render()
        await waitFor(() => expect(checkedValue(view, "bot-runtime")).toBe("claude"))
        fireEvent.click(view.getByRole("button", { name: "Create bot" }))
        await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringMatching(expected)))
        view.unmount()
      }
    } finally {
      toastError.mockRestore()
    }
  })
})
