import React from "react"
import { describe, expect, it, vi } from "vitest"
import { act, render, screen } from "@/test/react-dom-harness"
import { ReasoningEffortField } from "./reasoning-effort-field"

vi.mock("@/components/ui/label", () => ({
  Label: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("label", null, children),
}))

let selectOnChange: ((value: string | null) => void) | undefined

vi.mock("@/components/ui/select", () => ({
  Select: ({ children, disabled, items, value, onValueChange }: {
    children?: React.ReactNode
    disabled?: boolean
    items?: unknown[]
    value?: string
    onValueChange?: (value: string | null) => void
  }) => {
    selectOnChange = onValueChange
    return React.createElement("select", {
      disabled,
      value,
      "data-items": JSON.stringify(items),
      onChange: (event: React.ChangeEvent<HTMLSelectElement>) => onValueChange?.(event.target.value),
    }, children)
  },
  SelectContent: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  SelectItem: ({ children, value }: { children?: React.ReactNode; value: string }) =>
    React.createElement("option", { value }, children),
  SelectTrigger: ({ children, ...props }: React.ComponentProps<"button">) =>
    React.createElement("button", props, children),
  SelectValue: ({ placeholder }: { placeholder?: string }) =>
    React.createElement("span", null, placeholder),
}))

const RUNTIME = {
  reasoning: {
    updateMode: "live_next_turn" as const,
    defaultModelId: "gpt-5",
    models: [{
      id: "gpt-5",
      supportedReasoningEfforts: [
        { value: "minimal" },
        { value: "future_level", description: "A future runtime-provided level" },
      ],
      defaultReasoningEffort: "minimal",
    }],
  },
}

function renderField(props: Partial<React.ComponentProps<typeof ReasoningEffortField>> = {}) {
  const onChange = vi.fn()
  const renderer = render(React.createElement(ReasoningEffortField, {
    runtime: RUNTIME,
    model: "gpt-5",
    daemonVersion: "0.1.25",
    value: null,
    onChange,
    ...props,
  }))
  return { renderer, onChange }
}

describe("ReasoningEffortField", () => {
  it("shows exact Default without claiming the catalog default or changing storage", () => {
    const { renderer, onChange } = renderField()
    const select = renderer.container.querySelector("select")!
    expect(select).toBeEnabled()
    expect(JSON.parse(select.dataset.items!)).toEqual([
      { value: "__default__", label: "Default" },
      { value: "minimal", label: "Minimal" },
      { value: "future_level", label: "Future_level" },
    ])
    expect([...renderer.container.querySelectorAll("option")].map((node) => node.value)).toEqual([
      "__default__",
      "minimal",
      "future_level",
    ])
    expect(
      screen.getByText(
        "Controls how deeply this bot thinks before replying. Default lets the AI agent choose automatically.",
      ),
    ).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it("keeps genuine current-daemon unavailability distinct from upgrade guidance", () => {
    const { renderer } = renderField({ runtime: { reasoning: undefined } })
    expect(renderer.container.querySelector("select")).toBeDisabled()
    expect(screen.getByText("Not adjustable for this AI agent and model."))
      .toBeInTheDocument()
  })

  it("preserves an explicit effort when an old daemon has no catalog evidence", () => {
    const { renderer, onChange } = renderField({
      runtime: { reasoning: undefined },
      daemonVersion: "0.1.24",
      value: "low",
    })
    expect(JSON.parse(renderer.container.querySelector("select")!.dataset.items!)).toEqual([
      { value: "__default__", label: "Default" },
      { value: "low", label: "Low" },
    ])
    expect(onChange).not.toHaveBeenCalled()
  })

  it("shows only the Machines guidance when an old daemon has no catalog", () => {
    const { renderer } = renderField({
      runtime: { reasoning: undefined },
      daemonVersion: "0.1.24",
    })
    expect(screen.getByText("Update this machine in Machines to adjust thinking effort."))
      .toBeInTheDocument()
    expect(renderer.container.querySelectorAll("code")).toHaveLength(0)
    expect(screen.queryByRole("button", { name: "Update daemon…" })).not.toBeInTheDocument()
    expect(screen.queryByTestId("machine-update-confirm")).not.toBeInTheDocument()
  })

  it("maps xhigh effort to Extra high and labels the field Thinking effort", () => {
    const { renderer } = renderField({
      runtime: {
        reasoning: {
          updateMode: "live_next_turn",
          models: [{ id: "gpt-5", supportedReasoningEfforts: [{ value: "xhigh" }] }],
        },
      },
      value: "xhigh",
    })
    expect(screen.getByText("Thinking effort")).toBeInTheDocument()
    expect(JSON.parse(renderer.container.querySelector("select")!.dataset.items!)).toContainEqual({
      value: "xhigh",
      label: "Extra high",
    })
  })

  it("resets an incompatible selected value to Default", () => {
    const { onChange } = renderField({ value: "ultra" })
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it("preserves an override when the reported model has no effort metadata", () => {
    const { renderer, onChange } = renderField({
      runtime: { reasoning: { updateMode: "live_next_turn", models: [
        { id: "claude-sonnet-4-6", supportedReasoningEfforts: [] },
      ] } },
      model: "claude-sonnet-4-6",
      value: "high",
    })
    expect(renderer.container.querySelector("select")).toBeDisabled()
    expect(JSON.parse(renderer.container.querySelector("select")!.dataset.items!))
      .toContainEqual({ value: "high", label: "High" })
    expect(onChange).not.toHaveBeenCalled()
  })

  it("preserves an override for a custom model absent from the catalog", () => {
    const { onChange } = renderField({ model: "custom-model", value: "high" })
    expect(onChange).not.toHaveBeenCalled()
  })

  it("exposes only Antigravity's reported variants for its default model", () => {
    const { renderer, onChange } = renderField({
      runtime: { reasoning: {
        updateMode: "live_next_turn",
        defaultModelId: "gemini-3.1-pro-high",
        models: [{
          id: "gemini-3.1-pro-high",
          supportedReasoningEfforts: [{ value: "high" }, { value: "low" }],
          defaultReasoningEffort: "high",
        }],
      } },
      model: null,
    })
    const select = renderer.container.querySelector("select")!
    expect(select).toBeEnabled()
    expect([...renderer.container.querySelectorAll("option")].map((node) => node.value))
      .toEqual(["__default__", "high", "low"])
    expect(onChange).not.toHaveBeenCalled()
    act(() => selectOnChange?.("low"))
    expect(onChange).toHaveBeenLastCalledWith("low")
    act(() => selectOnChange?.("__default__"))
    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it("preserves stored effort when an on-demand catalog arrives without effort metadata", () => {
    const { renderer, onChange } = renderField({ runtime: { reasoning: undefined }, model: "native-id", value: "high" })
    expect(onChange).not.toHaveBeenCalled()
    renderer.rerender(React.createElement(ReasoningEffortField, {
      runtime: { reasoning: { updateMode: "context_preserving_restart", models: [
        { id: "native-id", supportedReasoningEfforts: [] },
      ] } },
      model: "native-id", daemonVersion: "0.1.52", value: "high", onChange,
    }))
    expect(renderer.container.querySelector("select")).toBeDisabled()
    expect(JSON.parse(renderer.container.querySelector("select")!.dataset.items!))
      .toContainEqual({ value: "high", label: "High" })
    expect(onChange).not.toHaveBeenCalled()
  })

  it("enables Claude effort choices and resets incompatible values on Default and explicit custom models", () => {
    const efforts = [
      { value: "low" },
      { value: "medium" },
      { value: "high" },
      { value: "xhigh" },
      { value: "max" },
    ]
    const claudeRuntime = {
      reasoning: {
        catalogOrigin: "adapter_suggestions" as const,
        updateMode: "context_preserving_restart" as const,
        models: [
          { id: "opus", supportedReasoningEfforts: efforts },
          { id: "sonnet", supportedReasoningEfforts: efforts },
          { id: "haiku", supportedReasoningEfforts: efforts },
        ],
      },
    }

    const defaultView = renderField({ runtime: claudeRuntime, model: null, value: "xhigh" })
    const defaultSelect = defaultView.renderer.container.querySelector("select")!
    expect(defaultSelect).toBeEnabled()
    expect([...defaultView.renderer.container.querySelectorAll("option")].map((node) => node.value))
      .toEqual(["__default__", "low", "medium", "high", "xhigh", "max"])
    expect(defaultView.onChange).not.toHaveBeenCalled()

    const resetDefault = renderField({ runtime: claudeRuntime, model: null, value: "minimal" })
    expect(resetDefault.onChange).toHaveBeenCalledWith(null)

    const resetCustom = renderField({
      runtime: claudeRuntime,
      model: "claude-opus-5-6",
      value: "minimal",
    })
    expect(resetCustom.onChange).toHaveBeenCalledWith(null)
  })

})
