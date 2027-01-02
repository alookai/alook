import { afterEach, describe, expect, it, vi } from "vitest"
import React from "react"
import { setLocale } from "#paraglide/runtime"
import {
  community_bots_runtime_hidden_unavailable,
} from "#paraglide/messages/community_bots_runtime_hidden_unavailable"
import { community_bots_runtime_unavailable } from "#paraglide/messages/community_bots_runtime_unavailable"
import { fireEvent, render, screen, act, waitFor } from "@/test/react-dom-harness"

vi.mock("@/components/brand/provider-logo", () => ({
  ProviderLogo: () => React.createElement("span", { "data-mock": "provider-logo" }),
}))

vi.mock("@/lib/utils", () => ({
  cn: (...values: unknown[]) => values.filter(Boolean).join(" "),
}))

vi.mock("./model-field", () => ({
  ModelField: ({ runtime, value }: { runtime: { id: string } | null; value: string | null }) =>
    React.createElement("div", { "data-runtime": runtime?.id, "data-model": value }),
}))

vi.mock("./reasoning-effort-field", () => ({
  ReasoningEffortField: ({ daemonVersion }: {
    daemonVersion?: string
  }) => React.createElement("div", {
    "data-testid": "reasoning-effort-field",
    "data-daemon-version": daemonVersion,
  }),
}))

import { BotRuntimeFields } from "./bot-runtime-fields"

const OPTIONS = [
  { id: "claude", unhealthy: true },
  { id: "codex", unhealthy: false },
  { id: "cursor", unhealthy: true },
]

function renderFields(overrides: Partial<React.ComponentProps<typeof BotRuntimeFields>> = {}) {
  const onRuntimeChange = vi.fn()
  const onModelChange = vi.fn()
  const onReasoningEffortChange = vi.fn()
  const renderer = render(React.createElement(BotRuntimeFields, {
    options: OPTIONS,
    runtime: "claude",
    model: "claude-sonnet-4-6",
    reasoningEffort: "high",
    onRuntimeChange,
    onModelChange,
    onReasoningEffortChange,
    ...overrides,
  }))
  return { renderer, onRuntimeChange, onModelChange, onReasoningEffortChange }
}

function radio(renderer: ReturnType<typeof render>, value: string) {
  return renderer.container.querySelector<HTMLInputElement>(`input[value="${value}"]`)!
}

describe("BotRuntimeFields", () => {
  it("keeps the selected unhealthy runtime enabled and collapses other unhealthy options", () => {
    const { renderer } = renderFields()
    expect(radio(renderer, "claude")).toBeEnabled()
    expect(radio(renderer, "codex")).toBeEnabled()
    expect(renderer.container.querySelector('input[value="cursor"]')).toBeNull()
    expect(radio(renderer, "claude").closest("label")).toHaveClass("stagger-fade")
    expect(radio(renderer, "codex").closest("label")).toHaveClass("stagger-fade")
    const hiddenHint = renderer.container.querySelector('[data-slot="bot-runtime-hidden-unavailable"]')
    expect(hiddenHint).not.toBeNull()
    expect(hiddenHint).toHaveTextContent("1 unavailable on this machine")
  })

  it("changes runtime and clears the previous provider model together", () => {
    const { renderer, onRuntimeChange, onModelChange, onReasoningEffortChange } = renderFields()
    fireEvent.click(radio(renderer, "codex"))
    expect(onRuntimeChange).toHaveBeenCalledWith("codex")
    expect(onModelChange).toHaveBeenCalledWith(null)
    expect(onReasoningEffortChange).toHaveBeenCalledWith(null)
  })

  it("does not clear the model when the selected runtime is chosen again", () => {
    const { renderer, onRuntimeChange, onModelChange } = renderFields()
    fireEvent.click(radio(renderer, "claude"))
    expect(onRuntimeChange).not.toHaveBeenCalled()
    expect(onModelChange).not.toHaveBeenCalled()
  })

  it("selects the CLI separately from ACP and clears the prior model and effort", () => {
    const { renderer, onRuntimeChange, onModelChange, onReasoningEffortChange } = renderFields({
      options: [{ id: "antigravity", unhealthy: false }, { id: "agy", unhealthy: false }],
      runtime: "antigravity",
    })
    fireEvent.click(renderer.getByRole("radio", { name: "Antigravity CLI" }))
    expect(onRuntimeChange).toHaveBeenCalledWith("agy")
    expect(onModelChange).toHaveBeenCalledWith(null)
    expect(onReasoningEffortChange).toHaveBeenCalledWith(null)
    expect(radio(renderer, "antigravity")).toHaveAttribute("value", "antigravity")
  })

  it("exposes optional motion targets without changing the form contract", () => {
    const { renderer } = renderFields({
      motionTargetPrefix: "runtime",
      modelMotionTarget: "model",
    })
    expect(
      renderer.container.querySelector('[data-motion-target="runtime-codex"]'),
    ).toBeInTheDocument()
    expect(
      renderer.container.querySelector('[data-motion-target="runtime-codex"]'),
    ).not.toHaveClass("stagger-fade")
    expect(
      renderer.container.querySelector('[data-motion-target="model"]'),
    ).toBeInTheDocument()
    expect(radio(renderer, "codex")).toHaveAttribute("name", "edit-bot-runtime")
  })

  it("supports keyboard selection and skips unavailable runtimes", async () => {
    const { renderer, onRuntimeChange, onModelChange, onReasoningEffortChange } = renderFields()
    const selected = renderer.getByRole("radio", { name: /Claude/ })
    act(() => selected.focus())
    fireEvent.keyDown(selected, { key: "ArrowDown" })
    await waitFor(() => expect(renderer.getByRole("radio", { name: "Codex (automatic)" })).toHaveFocus())
    expect(renderer.getByRole("radio", { name: "Codex (automatic)" })).toHaveFocus()
    expect(onRuntimeChange).toHaveBeenCalledWith("codex")
    expect(onModelChange).toHaveBeenCalledWith(null)
    expect(onReasoningEffortChange).toHaveBeenCalledWith(null)
  })

  it("renders supported agents without Gemini when no runtimes are available", () => {
    const { renderer } = renderFields({ options: [], runtime: "" })
    expect(renderer.getByText(/Install Claude Code, Codex, Cursor, or OpenCode/i)).toBeInTheDocument()
    expect(renderer.queryByText(/Gemini/i)).toBeNull()
  })

  it("forwards only the selected daemon version to reasoning effort", () => {
    renderFields({ daemonVersion: "0.1.24" })
    expect(screen.getByTestId("reasoning-effort-field"))
      .toHaveAttribute("data-daemon-version", "0.1.24")
  })

  it("localizes the unhealthy runtime badge and hidden-unavailable hint for active locale", () => {
    setLocale("zh-CN", { reload: false })
    const { renderer } = renderFields()
    expect(renderer.getAllByText(community_bots_runtime_unavailable())).toHaveLength(1)
    expect(
      renderer.getByText(community_bots_runtime_hidden_unavailable({ count: "1" })),
    ).toBeInTheDocument()
  })

  it("pins healthy lastUsedRuntime to index 0 with Last used badge and ignores unhealthy lastUsedRuntime", () => {
    const { renderer } = renderFields({
      options: [
        { id: "claude", unhealthy: false },
        { id: "codex-cli", unhealthy: false },
        { id: "cursor", unhealthy: true },
      ],
      runtime: "codex-cli",
      lastUsedRuntime: "codex-cli",
    })
    const radios = [...renderer.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    expect(radios.map((el) => el.value)).toEqual(["codex-cli", "claude"])
    expect(radios[0]!.closest("label")).toHaveTextContent("Last used")
    expect(radios[1]!.closest("label")).not.toHaveTextContent("Last used")
    renderer.unmount()

    const unhealthyPin = renderFields({
      options: [
        { id: "claude", unhealthy: false },
        { id: "cursor", unhealthy: true },
      ],
      runtime: "cursor",
      lastUsedRuntime: "cursor",
    })
    const unhealthyRadios = [
      ...unhealthyPin.renderer.container.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    ]
    expect(unhealthyRadios.map((el) => el.value)).toEqual(["claude", "cursor"])
    expect(unhealthyPin.renderer.queryByText("Last used")).toBeNull()
  })

  it("caps stacked icons at 5 with +N overflow chip and reveals hidden names via touch-safe tooltip", async () => {
    const { renderer } = renderFields({
      options: [
        { id: "claude", unhealthy: false },
        { id: "cursor", unhealthy: true },
        { id: "agy", unhealthy: true },
        { id: "opencode", unhealthy: true },
        { id: "copilot", unhealthy: true },
        { id: "codex-cli", unhealthy: true },
        { id: "codex-app", unhealthy: true },
      ],
      runtime: "claude",
    })
    const trigger = renderer.container.querySelector<HTMLButtonElement>(
      '[data-slot="bot-runtime-hidden-unavailable"]',
    )!
    expect(trigger).not.toBeNull()
    expect(trigger).toHaveTextContent("6 unavailable on this machine")
    expect(trigger.querySelectorAll('[data-mock="provider-logo"]')).toHaveLength(5)
    expect(trigger).toHaveTextContent("+1")

    fireEvent.click(trigger)
    await waitFor(() => {
      const tip = document.querySelector('[data-touch-allowed="true"]')
      expect(tip).not.toBeNull()
      expect(tip).toHaveTextContent("Cursor · Antigravity CLI · OpenCode · GitHub Copilot · Codex CLI · Codex App")
    })

    // Escape closes tap-opened tooltip; hover opens hover-mode tooltip and mouseLeave closes it.
    fireEvent.keyDown(document, { key: "Escape" })
    await waitFor(() => {
      expect(document.querySelector('[data-touch-allowed="true"]')).toBeNull()
    })

    fireEvent.pointerEnter(trigger)
    fireEvent.mouseEnter(trigger)
    await waitFor(() => {
      expect(document.querySelector('[data-touch-allowed="true"]')).not.toBeNull()
    })
    fireEvent.pointerLeave(trigger)
    fireEvent.mouseLeave(trigger)
    await waitFor(() => {
      expect(document.querySelector('[data-touch-allowed="true"]')).toBeNull()
    })

    fireEvent.click(trigger)
    await waitFor(() => {
      expect(document.querySelector('[data-touch-allowed="true"]')).not.toBeNull()
    })
    fireEvent.click(trigger)
    await waitFor(() => {
      expect(document.querySelector('[data-touch-allowed="true"]')).toBeNull()
    })
  })

  it("renders tonal empty block with stacked icons and Open Machines CTA when all runtimes are unavailable", () => {
    const onOpenMachines = vi.fn()
    const { renderer } = renderFields({
      options: [
        { id: "cursor", unhealthy: true },
        { id: "agy", unhealthy: true },
      ],
      runtime: "",
      onOpenMachines,
    })
    const emptyBlock = renderer.container.querySelector('[data-slot="bot-runtime-empty"]')
    expect(emptyBlock).not.toBeNull()
    expect(emptyBlock).toHaveTextContent("2 unavailable on this machine")
    expect(renderer.container.querySelector('[role="radiogroup"]')).toBeNull()
    fireEvent.click(renderer.getByRole("button", { name: "Open Machines" }))
    expect(onOpenMachines).toHaveBeenCalledOnce()
  })

  it("skips resetting model and effort when resetModelOnRuntimeChange is false", () => {
    const { renderer, onRuntimeChange, onModelChange, onReasoningEffortChange } = renderFields({
      resetModelOnRuntimeChange: false,
    })
    fireEvent.click(radio(renderer, "codex"))
    expect(onRuntimeChange).toHaveBeenCalledWith("codex")
    expect(onModelChange).not.toHaveBeenCalled()
    expect(onReasoningEffortChange).not.toHaveBeenCalled()
  })
})

afterEach(() => {
  setLocale("en", { reload: false })
})

it("selects Codex App and CLI as separate backends and clears incompatible model settings", () => {
  const { renderer, onRuntimeChange, onModelChange, onReasoningEffortChange } = renderFields({
    options: [{ id: "codex-app", unhealthy: false }, { id: "codex-cli", unhealthy: false }],
    runtime: "codex-app",
  })
  expect(renderer.getByRole("radio", { name: "Codex App" })).toBeChecked()
  fireEvent.click(renderer.getByRole("radio", { name: "Codex CLI" }))
  expect(onRuntimeChange).toHaveBeenCalledExactlyOnceWith("codex-cli")
  expect(onModelChange).toHaveBeenCalledExactlyOnceWith(null)
  expect(onReasoningEffortChange).toHaveBeenCalledExactlyOnceWith(null)
})
