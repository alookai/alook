import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { BotPiiList } from "./bot-pii-list"

const plugins = [
  { id: "secrets", name: "Secrets", description: "Blocks access tokens", enabled: true },
  { id: "email", name: "Email addresses", description: "Blocks email addresses", enabled: false },
]
const props = () => ({ botName: "Alli", plugins, pending: false, onSetEnabled: vi.fn(), onDelete: vi.fn().mockResolvedValue(true) })

describe("PII plugin controls", () => {
  it("preserves pipeline order, shows inline Active/Off status + index caps, and waits for confirmed state after toggling", () => {
    const input = props()
    render(<BotPiiList {...input} />)
    const list = screen.getByRole("list")
    expect(list).toHaveClass("gap-3")
    expect(list.className).not.toMatch(/\bdivide-y\b/)
    const items = screen.getAllByRole("listitem")
    expect(items.map(row => row.getAttribute("data-testid"))).toEqual(["pii-plugin-secrets", "pii-plugin-email"])
    for (const item of items) {
      expect(item).toHaveClass("rounded-xl")
      expect(item.className).not.toMatch(/\bborder-t\b/)
    }
    expect(items[0]).toHaveTextContent("1")
    expect(items[0]).toHaveTextContent("Active")
    expect(items[1]).toHaveTextContent("2")
    expect(items[1]).toHaveTextContent("Off")
    fireEvent.click(screen.getByRole("switch", { name: "Secrets filter" }))
    expect(input.onSetEnabled).toHaveBeenCalledWith("secrets", false)
    expect(screen.getByRole("switch", { name: "Secrets filter" })).toBeChecked()
  })

  it("renders starter presets with local-blocking wording when no filters exist", () => {
    const onStartPreset = vi.fn()
    const { container } = render(<BotPiiList {...props()} plugins={[]} onStartPreset={onStartPreset} />)
    expect(container.textContent).not.toMatch(/redact|mask|hide/i)
    fireEvent.click(screen.getByTestId("pii-preset-phone-email"))
    expect(onStartPreset).toHaveBeenCalledWith(expect.not.stringMatching(/redact/i))
  })

  it.each([{ pending: true }, { unavailable: "Machine is offline. Reconnect to manage filters." }])("blocks writes when unavailable: %j", overrides => {
    const input = { ...props(), ...overrides }
    render(<BotPiiList {...input} />)
    expect(screen.getByRole("switch", { name: "Secrets filter" })).toHaveAttribute("aria-disabled", "true")
    fireEvent.click(screen.getByRole("switch", { name: "Secrets filter" }))
    expect(screen.getByRole("button", { name: "Actions for Secrets" })).toBeDisabled()
    expect(input.onSetEnabled).not.toHaveBeenCalled()
  })

  it("requires explicit delete confirmation and keeps failures open", async () => {
    const input = props()
    input.onDelete.mockResolvedValue(false)
    const view = render(<BotPiiList {...input} />)
    fireEvent.click(screen.getByRole("button", { name: "Actions for Secrets" }))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }))
    expect(input.onDelete).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(input.onDelete).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    fireEvent.click(screen.getByRole("button", { name: "Actions for Secrets" }))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }))
    fireEvent.click(screen.getByRole("button", { name: "Delete filter" }))
    await waitFor(() => expect(input.onDelete).toHaveBeenCalledWith("secrets"))
    view.rerender(<BotPiiList {...input} error="Could not confirm the change. Reload filters." />)
    expect(screen.getByRole("alertdialog")).toBeVisible()
    input.onDelete.mockResolvedValue(true)
    fireEvent.click(screen.getByRole("button", { name: "Delete filter" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
  })

  it("highlights and scrolls matching filter row into view, dismisses on interaction, and no-ops cleanly when unknown", () => {
    const scrollIntoView = vi.fn()
    const onDismissHighlight = vi.fn()
    const input = props()
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    try {
      const view = render(
        <BotPiiList {...input} highlightedFilterId="email" onDismissHighlight={onDismissHighlight} />,
      )
      const emailRow = screen.getByTestId("pii-plugin-email")
      const secretsRow = screen.getByTestId("pii-plugin-secrets")
      expect(emailRow).toHaveAttribute("data-highlighted", "true")
      expect(secretsRow).not.toHaveAttribute("data-highlighted")
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      expect(scrollIntoView).toHaveBeenCalledWith({
        behavior: expect.stringMatching(/^(smooth|auto)$/),
        block: "center",
      })

      // Interacting with the highlighted filter dismisses highlight.
      fireEvent.pointerDown(emailRow)
      expect(onDismissHighlight).toHaveBeenCalledTimes(1)

      // Unknown / deleted filter id is a graceful no-op (zero highlight, zero scroll).
      scrollIntoView.mockClear()
      view.rerender(<BotPiiList {...input} highlightedFilterId="deleted-filter" onDismissHighlight={onDismissHighlight} />)
      expect(screen.getByTestId("pii-plugin-email")).not.toHaveAttribute("data-highlighted")
      expect(screen.getByTestId("pii-plugin-secrets")).not.toHaveAttribute("data-highlighted")
      expect(scrollIntoView).not.toHaveBeenCalled()
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
    }
  })
})
