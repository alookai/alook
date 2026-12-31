import { afterEach, describe, expect, it, vi } from "vitest"
import React from "react"
import { setLocale } from "#paraglide/runtime"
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
  it("keeps the selected unhealthy runtime enabled and disables other unhealthy options", () => {
    const { renderer } = renderFields()
    expect(radio(renderer, "claude")).toBeEnabled()
    expect(radio(renderer, "codex")).toBeEnabled()
    expect(radio(renderer, "cursor")).toBeDisabled()
    expect(radio(renderer, "claude").closest("label")).toHaveClass("stagger-fade")
    expect(radio(renderer, "codex").closest("label")).toHaveClass("stagger-fade")
    expect(radio(renderer, "cursor").closest("label")).not.toHaveClass("stagger-fade")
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

  it("localizes the unhealthy runtime badge for active locale", () => {
    setLocale("zh-CN", { reload: false })
    const { renderer } = renderFields()
    expect(renderer.getAllByText(community_bots_runtime_unavailable())).toHaveLength(2)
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
