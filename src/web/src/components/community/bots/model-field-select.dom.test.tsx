import React from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { ModelField } from "./model-field"

const runtime = {
  id: "antigravity",
  reasoning: {
    updateMode: "live_next_turn" as const,
    defaultModelId: "gemini-3.1-pro-high",
    models: ["gemini-3.1-pro-high", "gemini-3.1-pro-low"].map((id) => ({
      id,
      supportedReasoningEfforts: [{ value: "high" }, { value: "low" }],
    })),
  },
}

describe("ModelField with the real Select", () => {
  it("keeps a controlled preview menu inside its inert container without autofocusing the filter", async () => {
    const host = document.createElement("div");
    host.setAttribute("inert", "");
    document.body.appendChild(host);
    const onChange = vi.fn();
    try {
      const view = render(<ModelField runtime={{ ...runtime, id: "opencode" }} value={null} onChange={onChange} menu={{ open: true, container: host }} />);
      await act(async () => {});
      expect(host.querySelectorAll('[role="option"]')).toHaveLength(3);
      expect(host.querySelector('[data-slot="select-content"]')).not.toHaveClass("p-1.5");
      expect(host.querySelector("[data-alook-menu-items]")).toHaveClass("p-1");
      const fixedControls = host.querySelector('[data-testid="bot-model-fixed-controls"]');
      expect(fixedControls).toHaveClass("shrink-0");
      expect(fixedControls).not.toHaveClass("bg-popover");
      for (const option of host.querySelectorAll('[role="option"]')) {
        expect(option).toHaveClass("min-h-10", "py-2", "pr-9", "pl-3", "leading-snug");
      }
      expect(host.querySelector('[data-testid="bot-model-filter-input"]')).not.toBe(document.activeElement);
      expect(onChange).not.toHaveBeenCalled();
      view.rerender(<ModelField runtime={{ ...runtime, id: "opencode" }} value="gemini-3.1-pro-high" onChange={onChange} menu={{ open: false, container: host }} />);
      await act(async () => {});
      expect(screen.getByTestId("bot-model-select")).toHaveTextContent("gemini-3.1-pro-high");
      expect(onChange).not.toHaveBeenCalled();
      view.unmount();
    } finally { host.remove(); }
  });
  it("notifies discovery only when the actual model popup opens", async () => {
    const onOpenChange = vi.fn()
    render(<ModelField runtime={runtime} value={null} onChange={vi.fn()}
      discovery={{ isPending: false, error: null, onOpenChange, retry: vi.fn() }} />)
    expect(onOpenChange).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByTestId("bot-model-select")) })
    expect(onOpenChange).toHaveBeenCalledWith(true)
  })

  it("shows model discovery loading without clearing the stored selection or Default", async () => {
    const onChange = vi.fn()
    render(<ModelField runtime={runtime} value="gemini-3.1-pro-high" onChange={onChange}
      discovery={{ isPending: true, error: null, onOpenChange: vi.fn(), retry: vi.fn() }} />)
    await act(async () => { fireEvent.click(screen.getByTestId("bot-model-select")) })
    const status = screen.getByRole("status", { name: "Loading models…" })
    expect(status).toHaveAttribute("aria-busy", "true")
    expect(status).toHaveTextContent("Loading models…")
    expect(status.querySelector(".sr-only")).toHaveTextContent("Loading models…")
    expect(status.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(3)
    expect(screen.getByTestId("bot-model-select")).toHaveTextContent("gemini-3.1-pro-high")
    expect(screen.getByRole("option", { name: "Default (Antigravity's own default)" })).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it("retries a model discovery failure without selecting or submitting a model", async () => {
    const retry = vi.fn(), onChange = vi.fn()
    render(<ModelField runtime={runtime} value="gemini-3.1-pro-high" onChange={onChange}
      discovery={{ isPending: false, error: "Could not load models", onOpenChange: vi.fn(), retry }} />)
    await act(async () => { fireEvent.click(screen.getByTestId("bot-model-select")) })
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load models")
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })) })
    expect(retry).toHaveBeenCalledOnce()
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByTestId("bot-model-select")).toHaveTextContent("gemini-3.1-pro-high")
  })
  it.each([true, false])("requires OpenCode selection with a catalog=%s and keeps empty Custom editable", async (catalog) => {
    const selectedRuntime = { ...runtime, id: "opencode", reasoning: catalog ? runtime.reasoning : undefined }
    function Controlled() {
      const [value, setValue] = React.useState<string | null>(null)
      return <ModelField runtime={selectedRuntime} value={value} onChange={setValue} />
    }
    render(<Controlled />)
    const trigger = screen.getByTestId("bot-model-select")
    expect(trigger).toHaveTextContent("Select a model")
    expect(trigger).toHaveAttribute("aria-required", "true")
    await act(async () => { fireEvent.click(trigger) })
    expect(screen.queryByRole("option", { name: /Default/ })).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole("option", { name: "Custom…" })) })
    const input = screen.getByRole("textbox", { name: "Custom model" })
    await act(async () => { fireEvent.change(input, { target: { value: "provider/custom" } }) })
    expect(input).toHaveValue("provider/custom")
    await act(async () => { fireEvent.change(input, { target: { value: "   " } }) })
    expect(input).toBeInTheDocument()
    expect(trigger).toHaveTextContent("Custom…")
  })

  it("filters an edited model without changing its selection", async () => {
    const onChange = vi.fn()
    render(<ModelField runtime={runtime} value="gemini-3.1-pro-high" onChange={onChange} />)
    expect(screen.getByTestId("bot-model-select")).toHaveTextContent("gemini-3.1-pro-high")
    await act(async () => { fireEvent.click(screen.getByTestId("bot-model-select")) })
    const filter = screen.getByTestId("bot-model-filter-input")
    await act(async () => { fireEvent.change(filter, { target: { value: "gemini-3.1-pro-low" } }) })
    expect(filter).toHaveValue("gemini-3.1-pro-low")
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByTestId("bot-model-select")).toHaveTextContent("gemini-3.1-pro-high")
    expect(screen.getByTestId("bot-model-probe-results").querySelectorAll('[role="option"]')).toHaveLength(1)
    await act(async () => { fireEvent.click(screen.getByRole("option", { name: "gemini-3.1-pro-low" })) })
    expect(onChange).toHaveBeenLastCalledWith("gemini-3.1-pro-low")
  })

  it("keeps explicit Default selectable while the current model is filtered out", async () => {
    const onChange = vi.fn()
    render(<ModelField runtime={runtime} value="gemini-3.1-pro-high" onChange={onChange} />)
    await act(async () => { fireEvent.click(screen.getByTestId("bot-model-select")) })
    const filter = screen.getByTestId("bot-model-filter-input")
    await act(async () => { fireEvent.change(filter, { target: { value: "no-match" } }) })
    expect(filter).toHaveValue("no-match")
    expect(screen.getByRole("status")).toHaveTextContent("No matching models")
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByTestId("bot-model-select")).toHaveTextContent("gemini-3.1-pro-high")
    const option = screen.getByRole("option", { name: "Default (Antigravity's own default)" })
    await act(async () => { fireEvent.pointerDown(option, { pointerType: "mouse" }) })
    await act(async () => { fireEvent.click(option) })
    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it("preserves a model chosen after opening a create form with Default", async () => {
    const onChange = vi.fn()
    function CreateModel() {
      const [value, setValue] = React.useState<string | null>(null)
      return <ModelField runtime={runtime} value={value} onChange={(next) => {
        setValue(next)
        onChange(next)
      }} />
    }
    render(<CreateModel />)
    await act(async () => { fireEvent.click(screen.getByTestId("bot-model-select")) })
    const high = screen.getByRole("option", { name: "gemini-3.1-pro-high" })
    await act(async () => { fireEvent.pointerDown(high, { pointerType: "mouse" }) })
    await act(async () => { fireEvent.click(high) })
    expect(onChange).toHaveBeenLastCalledWith("gemini-3.1-pro-high")
    onChange.mockClear()
    await act(async () => { fireEvent.click(screen.getByTestId("bot-model-select")) })
    const filter = screen.getByTestId("bot-model-filter-input")
    await act(async () => { fireEvent.change(filter, { target: { value: "gemini-3.1-pro-low" } }) })
    expect(filter).toHaveValue("gemini-3.1-pro-low")
    expect(screen.getByTestId("bot-model-select")).toHaveTextContent("gemini-3.1-pro-high")
    expect(onChange).not.toHaveBeenCalled()
  })

})
